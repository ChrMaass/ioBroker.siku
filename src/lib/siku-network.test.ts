import { rejects } from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { AddressInfo } from 'node:net';
import { expect } from 'chai';
import { useFakeTimers } from 'sinon';
import {
    buildDiscoveryPacket,
    buildPacket,
    buildWritePayload,
    calculateChecksum,
    decodeUnsignedLE,
    parsePacket,
} from './siku-protocol';
import { SikuFunction } from './siku-constants';
import { buildScheduleReadRequestChunks } from './siku-schedule';
import {
    discoverDevices,
    isDiscoverySelfEcho,
    parseDiscoveryResponse,
    readDevicePacket,
    sendWriteOnlyDevicePacket,
    RequestTimeoutError,
    synchronizeRtc,
    writeDevicePacket,
} from './siku-network';

class FakeUdpSocket extends EventEmitter {
    public broadcastEnabled = false;
    public readonly sentPackets: Array<{ payload: Buffer; port: number; address: string }> = [];
    public closed = false;

    public constructor(
        private readonly boundPort: number,
        private readonly onSend?: (socket: FakeUdpSocket, payload: Buffer, port: number, address: string) => void,
    ) {
        super();
    }

    public setBroadcast(flag: boolean): void {
        this.broadcastEnabled = flag;
    }

    public send(buffer: Buffer, port: number, address: string, callback: (error: Error | null) => void): void {
        this.sentPackets.push({ payload: Buffer.from(buffer), port, address });
        callback(null);
        this.onSend?.(this, Buffer.from(buffer), port, address);
    }

    public close(): void {
        this.closed = true;
    }

    public address(): AddressInfo {
        return {
            address: '0.0.0.0',
            family: 'IPv4',
            port: this.boundPort,
        };
    }
}

describe('SIKU unicast receive window', () => {
    const target = { host: '192.0.2.1', deviceId: '0123456789ABCDEF', password: '1111', retryDelaysMs: [0] };
    const remote = { address: target.host, port: 4000 };
    const response = (bytes: number[] | Buffer, id: string | Buffer = target.deviceId): Buffer =>
        buildPacket(id, '', SikuFunction.Response, Buffer.from(bytes));

    async function readPowerValue(...datagrams: Buffer[]): Promise<Buffer> {
        const socket = new FakeUdpSocket(4000, socket => {
            for (const datagram of datagrams) {
                socket.emit('message', datagram, remote);
            }
        });
        const packet = await readDevicePacket(
            { ...target, parameters: [{ parameter: 1 }] },
            { bindRequestSocket: () => Promise.resolve(socket) },
        );
        expect(socket.sentPackets).to.have.lengthOf(1);
        return packet.entries[0].value;
    }

    it('keeps listening after unrelated or malformed datagrams without resending the request', async () => {
        const socket = new FakeUdpSocket(4000, (socket, request) => {
            const stale = response([1, 0]);
            socket.emit('message', stale, { ...remote, address: '192.0.2.2' });
            socket.emit('message', stale, { ...remote, port: 4001 });
            socket.emit('message', Buffer.from([0xfd]), remote);
            const corrupt = response([1, 0]);
            corrupt[corrupt.length - 1] ^= 0xff;
            socket.emit('message', corrupt, remote);
            socket.emit('message', request, remote);
            socket.emit('message', response([0xfc, SikuFunction.Read, 1]), remote);
            socket.emit('message', response([1, 0], '0123456789ABCDE0'), remote);
            socket.emit('message', response([2, 3]), remote);
            socket.emit('message', response([1, 0, 1, 0]), remote);
            socket.emit('message', response([1, 1], target.deviceId.toLowerCase()), remote);
        });

        const packet = await readDevicePacket(
            { ...target, parameters: [{ parameter: 1 }] },
            { bindRequestSocket: () => Promise.resolve(socket) },
        );

        expect(packet.entries.map(entry => entry.value[0])).to.deep.equal([1]);
        expect(socket.sentPackets).to.have.lengthOf(1);
        expect(socket.closed).to.equal(true);
        expect(socket.listenerCount('message')).to.equal(0);
    });

    it('requires exact parameter multiplicities, allowing reordered entries and unsupported markers', async () => {
        const socket = new FakeUdpSocket(4000, socket => {
            socket.emit('message', response([1, 0, 2, 2]), remote);
            socket.emit('message', response([1, 0, 1, 0, 2, 2]), remote);
            socket.emit('message', response([2, 3, 0xfd, 2, 1, 1]), remote);
        });
        const packet = await readDevicePacket(
            { ...target, parameters: [{ parameter: 1 }, { parameter: 2 }, { parameter: 2 }] },
            { bindRequestSocket: () => Promise.resolve(socket) },
        );

        expect(packet.entries.map(entry => entry.parameter)).to.deep.equal([2, 2, 1]);
        expect(packet.entries[1].unsupported).to.equal(true);
        expect(socket.sentPackets).to.have.lengthOf(1);
    });

    it('does not match non-ASCII device IDs that decode to the expected text', async () => {
        const invalidId = Buffer.from(target.deviceId, 'ascii');
        invalidId[0] |= 0x80;
        const value = await readPowerValue(
            response([1, 0], invalidId),
            response([1, 1], target.deviceId.toLowerCase()),
        );
        expect(value[0]).to.equal(1);
    });

    it('does not copy control characters from the device ID into diagnostics', async () => {
        const foreign = response([1, 0], `\r\n${target.deviceId.slice(2)}`);
        await rejects(
            readDevicePacket(
                { ...target, parameters: [{ parameter: 1 }] },
                { requestOnce: () => Promise.resolve(foreign) },
            ),
            { message: `Device ID mismatch in response from ${target.host}` },
        );
    });

    it('checks the reported poll ID as well as the header before closing the socket', async () => {
        const reported = Buffer.from(target.deviceId.toLowerCase(), 'ascii');
        const nonAscii = Buffer.from(reported);
        nonAscii[0] |= 0x80;
        const socket = new FakeUdpSocket(4000, socket => {
            for (const id of [Buffer.from('0123456789ABCDE0'), nonAscii, reported]) {
                socket.emit('message', response([1, 1, 0xfe, id.length, 0x7c, ...id]), remote);
            }
        });
        const packet = await readDevicePacket(
            { ...target, parameters: [{ parameter: 1 }, { parameter: 0x7c }] },
            { bindRequestSocket: () => Promise.resolve(socket) },
        );

        expect(packet.entries[1].value).to.deep.equal(reported);
        expect(socket.sentPackets).to.have.lengthOf(1);
    });

    it('uses the matching header when the device ID parameter is unsupported', async () => {
        const packet = await readDevicePacket(
            { ...target, parameters: [{ parameter: 0x7c }] },
            { requestOnce: () => Promise.resolve(response([0xfd, 0x7c])) },
        );
        expect(packet.entries[0].unsupported).to.equal(true);
    });

    it('accepts a NUL-padded reported device ID without masking non-ASCII bytes', async () => {
        const padded = Buffer.from(`${target.deviceId.toLowerCase()}\0`, 'ascii');
        const packet = await readDevicePacket(
            { ...target, parameters: [{ parameter: 0x7c }] },
            { requestOnce: () => Promise.resolve(response([0xfe, padded.length, 0x7c, ...padded])) },
        );
        expect(packet.entries[0].value).to.deep.equal(padded);
    });

    it('skips an empty value but still accepts a zero byte as a valid response', async () => {
        const value = await readPowerValue(response([0xfe, 0, 1]), response([1, 0]));
        expect(value).to.deep.equal(Buffer.from([0]));
    });

    it('rejects an oversized password field even when the checksum and payload match', async () => {
        const valid = buildPacket(target.deviceId, '12345678', SikuFunction.Response, Buffer.from([1, 1]));
        const offset = 4 + target.deviceId.length;
        const invalid = Buffer.concat([valid.subarray(0, offset), Buffer.from([9, 0x39]), valid.subarray(offset + 1)]);
        invalid[invalid.length - 3] = 0;
        invalid.writeUInt16LE(calculateChecksum(invalid.subarray(0, -2)), invalid.length - 2);

        expect((await readPowerValue(invalid, valid))[0]).to.equal(1);
    });

    it('rejects non-response function changes even without an intervening parameter', async () => {
        const value = await readPowerValue(
            response([1, 0, 0xfc, SikuFunction.Read]),
            response([0xfc, SikuFunction.Read, 0xfc, SikuFunction.Response, 1, 0]),
            response([0xfc, SikuFunction.Response, 1, 1]),
        );
        expect(value[0]).to.equal(1);
    });

    it('skips a repeated 16-entry schedule reply while waiting for the 12-entry chunk', async () => {
        const [first, second] = buildScheduleReadRequestChunks();
        const socket = new FakeUdpSocket(4000, socket => {
            for (const chunk of [first, second]) {
                const entries = chunk.map(({ parameter, requestValue }) => ({
                    parameter,
                    value: [...(requestValue ?? []), 1, 0, 30, 6],
                }));
                socket.emit('message', response(buildWritePayload(entries)), remote);
            }
        });
        const packet = await readDevicePacket(
            { ...target, parameters: second },
            { bindRequestSocket: () => Promise.resolve(socket) },
        );

        expect(packet.entries.map(entry => entry.value.subarray(0, 2))).to.deep.equal(
            second.map(entry => entry.requestValue),
        );
        expect(socket.sentPackets).to.have.lengthOf(1);
    });

    it('does not accept an old poll with extra parameters as a write confirmation', async () => {
        const socket = new FakeUdpSocket(4000, socket => {
            socket.emit('message', response([1, 1, 2, 3]), remote);
            socket.emit('message', response([1, 1]), remote);
        });
        const packet = await writeDevicePacket(
            { ...target, parameters: [{ parameter: 1, value: [1] }] },
            { bindRequestSocket: () => Promise.resolve(socket) },
        );

        expect(packet.entries.map(entry => entry.parameter)).to.deep.equal([1]);
        expect(socket.sentPackets).to.have.lengthOf(1);
    });

    it('applies the same correlation rules to an injected single-response transport', async () => {
        await rejects(
            readDevicePacket(
                { ...target, parameters: [{ parameter: 1 }] },
                { requestOnce: () => Promise.resolve(response([1, 1, 2, 3])) },
            ),
            /unexpected parameter 0x0002/,
        );
    });

    it('does not turn a correlated write echo mismatch into a write retry', async () => {
        const socket = new FakeUdpSocket(4000, socket => socket.emit('message', response([1, 0]), remote));
        await rejects(
            writeDevicePacket(
                { ...target, retryDelaysMs: [0, 0], parameters: [{ parameter: 1, value: [1] }] },
                { bindRequestSocket: () => Promise.resolve(socket) },
            ),
            /Write response mismatch for parameter 0x0001/,
        );

        expect(socket.sentPackets).to.have.lengthOf(1);
        expect(socket.closed).to.equal(true);
    });

    it('allows a complete write echo to follow an empty one within the same window', async () => {
        const socket = new FakeUdpSocket(4000, socket => {
            socket.emit('message', response([0xfe, 0, 1]), remote);
            socket.emit('message', response([1, 1]), remote);
        });
        const packet = await writeDevicePacket(
            { ...target, parameters: [{ parameter: 1, value: [1] }] },
            { bindRequestSocket: () => Promise.resolve(socket) },
        );
        expect(packet.entries[0].value[0]).to.equal(1);
        expect(socket.sentPackets).to.have.lengthOf(1);
    });

    for (const count of [1, 2]) {
        it(`rejects an empty echo for occurrence ${count} at the deadline without resending`, async () => {
            const clock = useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
            try {
                const parameters = Array.from({ length: count }, () => ({ parameter: 1, value: [1] }));
                const echo = response(count === 1 ? [0xfe, 0, 1] : [1, 1, 0xfe, 0, 1]);
                const socket = new FakeUdpSocket(4000, socket => socket.emit('message', echo, remote));
                const result = rejects(
                    writeDevicePacket(
                        { ...target, timeoutMs: 100, retryDelaysMs: [0, 0], parameters },
                        { bindRequestSocket: () => Promise.resolve(socket) },
                    ),
                    /Write response mismatch for parameter 0x0001/,
                );
                await clock.tickAsync(99);
                expect(socket.closed).to.equal(false);
                await Promise.all([clock.tickAsync(101), result]);
                expect(socket.sentPackets).to.have.lengthOf(1);
                expect(socket.closed).to.equal(true);
                expect(clock.countTimers()).to.equal(0);
            } finally {
                clock.restore();
            }
        });
    }

    it('matches each repeated write value once even if the device reorders the echoes', async () => {
        const parameters = [1, 2].map(value => ({ parameter: 2, value: [value] }));
        const packet = await writeDevicePacket(
            { ...target, parameters },
            { requestOnce: () => Promise.resolve(response([2, 2, 2, 1])) },
        );
        expect(packet.entries.map(entry => entry.value[0])).to.deep.equal([2, 1]);
    });

    it('does not suppress the next attempt for an empty value in an unrelated poll', async () => {
        const clock = useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
        try {
            const first = new FakeUdpSocket(4000, socket =>
                socket.emit('message', response([0xfe, 0, 1, 2, 3]), remote),
            );
            const second = new FakeUdpSocket(4000, socket => socket.emit('message', response([1, 1]), remote));
            const request = writeDevicePacket(
                { ...target, timeoutMs: 100, retryDelaysMs: [0, 0], parameters: [{ parameter: 1, value: [1] }] },
                { bindRequestSocket: () => Promise.resolve(first.closed ? second : first) },
            );
            await Promise.all([clock.tickAsync(100), request]);
            expect(first.sentPackets).to.have.lengthOf(1);
            expect(second.sentPackets).to.have.lengthOf(1);
            expect(clock.countTimers()).to.equal(0);
        } finally {
            clock.restore();
        }
    });

    it('keeps the original deadline and the rejection reason even when the next attempt is silent', async () => {
        const clock = useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
        try {
            const first = new FakeUdpSocket(4000);
            const second = new FakeUdpSocket(4000);
            let attempts = 0;
            const result = rejects(
                readDevicePacket(
                    { ...target, timeoutMs: 100, retryDelaysMs: [0, 0], parameters: [{ parameter: 1 }] },
                    { bindRequestSocket: () => Promise.resolve(attempts++ === 0 ? first : second) },
                ),
                /timed out after 100 ms.*0x0002/,
            );

            await clock.tickAsync(99);
            first.emit('message', response([2, 1]), remote);
            expect(first.closed).to.equal(false);
            await clock.tickAsync(1);
            expect(first.closed).to.equal(true);
            expect(second.sentPackets).to.have.lengthOf(1);
            clock.tick(100);
            await result;
            expect(second.closed).to.equal(true);
            expect(attempts).to.equal(2);
            expect(clock.countTimers()).to.equal(0);
        } finally {
            clock.restore();
        }
    });

    it('rejects a datagram at the deadline even if the timeout callback has not run yet', async () => {
        // Advance only the monotonic clock, as if the event loop were busy.
        const clock = useFakeTimers({ toFake: ['performance'] });
        try {
            const socket = new FakeUdpSocket(4000, socket => {
                clock.tick(100);
                socket.emit('message', response([1, 1]), remote);
            });
            await rejects(
                readDevicePacket(
                    { ...target, timeoutMs: 100, parameters: [{ parameter: 1 }] },
                    { bindRequestSocket: () => Promise.resolve(socket) },
                ),
                /timed out after 100 ms/,
            );
            expect(socket.closed).to.equal(true);
            expect(socket.listenerCount('message')).to.equal(0);
        } finally {
            clock.restore();
        }
    });

    it('reports foreign UDP endpoints without parsing their payloads or extending the deadline', async () => {
        const clock = useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
        try {
            const socket = new FakeUdpSocket(4000);
            const result = rejects(
                readDevicePacket(
                    { ...target, timeoutMs: 100, parameters: [{ parameter: 1 }] },
                    { bindRequestSocket: () => Promise.resolve(socket) },
                ),
                /timed out after 100 ms.*discarded 2 .*192\.0\.2\.1:4001/,
            );
            await clock.tickAsync(99);
            socket.emit('message', Buffer.alloc(0), { ...remote, address: '192.0.2.2' });
            socket.emit('message', Buffer.alloc(0), { ...remote, port: 4001 });
            expect(socket.closed).to.equal(false);
            clock.tick(1);
            await result;
            expect(socket.closed).to.equal(true);
            expect(clock.countTimers()).to.equal(0);
        } finally {
            clock.restore();
        }
    });

    it('still aborts immediately after a rejected datagram and cleans up the socket', async () => {
        const controller = new AbortController();
        const socket = new FakeUdpSocket(4000, socket => {
            socket.emit('message', response([2, 1]), remote);
            controller.abort();
        });
        await rejects(
            readDevicePacket(
                { ...target, signal: controller.signal, parameters: [{ parameter: 1 }] },
                { bindRequestSocket: () => Promise.resolve(socket) },
            ),
            { name: 'AbortError' },
        );

        expect(socket.closed).to.equal(true);
        expect(socket.listenerCount('message')).to.equal(0);
        expect(() => socket.emit('error', new Error('late socket error'))).not.to.throw();
    });

    it('propagates a socket error after an unrelated datagram instead of waiting for a timeout', async () => {
        const failure = Object.freeze(new Error('interface unavailable'));
        const socket = new FakeUdpSocket(4000, socket => {
            socket.emit('message', response([2, 1]), remote);
            socket.emit('error', failure);
        });
        await rejects(
            readDevicePacket(
                { ...target, parameters: [{ parameter: 1 }] },
                { bindRequestSocket: () => Promise.resolve(socket) },
            ),
            error => error === failure,
        );
        expect(socket.closed).to.equal(true);
        expect(socket.listenerCount('message')).to.equal(0);
    });

    it('closes the socket even if sending throws synchronously', async () => {
        const socket = new FakeUdpSocket(4000);
        socket.send = () => {
            throw new Error('send failed');
        };
        await rejects(
            readDevicePacket(
                { ...target, parameters: [{ parameter: 1 }] },
                { bindRequestSocket: () => Promise.resolve(socket) },
            ),
            /send failed/,
        );
        expect(socket.closed).to.equal(true);
        expect(socket.listenerCount('message')).to.equal(0);
    });
});

describe('SIKU network helpers', () => {
    const discoveryResponseHex =
        'FDFD0210303031383030333534333533353330420006FE02B90E00FE107C30303138303033353433353335333042DD09';

    it('detects discovery self-echo packets and extracts discovery responses', () => {
        const discoveryPacket = buildDiscoveryPacket();
        const receivedAt = new Date('2026-04-17T00:00:00.000Z');

        expect(
            isDiscoverySelfEcho(
                discoveryPacket,
                { address: '192.168.55.51', port: 4000 },
                new Set(['192.168.55.51']),
                4000,
                discoveryPacket,
            ),
        ).to.equal(true);

        const device = parseDiscoveryResponse(
            Buffer.from(discoveryResponseHex, 'hex'),
            {
                address: '192.168.55.46',
                port: 4000,
            },
            receivedAt,
        );

        expect(device).to.deep.equal({
            host: '192.168.55.46',
            port: 4000,
            deviceId: '001800354353530B',
            deviceTypeCode: 14,
            deviceTypeHex: '0E00',
            receivedAt: '2026-04-17T00:00:00.000Z',
        });
    });

    it('normalizes lowercase discovery device ids to uppercase', () => {
        const response = buildPacket(
            '001800354353530b',
            '',
            SikuFunction.Response,
            Buffer.concat([
                Buffer.from([0xfe, 0x02, 0xb9, 0x0e, 0x00, 0xfe, 0x10, 0x7c]),
                Buffer.from('001800354353530b', 'ascii'),
            ]),
        );

        expect(parseDiscoveryResponse(response, { address: '192.168.55.46', port: 4000 })?.deviceId).to.equal(
            '001800354353530B',
        );
    });

    it('ignores discovery packets with invalid checksums, malformed packets or unexpected function codes', () => {
        const validPacket = Buffer.from(discoveryResponseHex, 'hex');
        const invalidChecksumPacket = Buffer.from(validPacket);
        invalidChecksumPacket[invalidChecksumPacket.length - 1] ^= 0xff;

        const nonResponsePacket = buildPacket(
            Buffer.from('001800354353530B', 'ascii'),
            '1111',
            SikuFunction.Read,
            Buffer.from([0x7c, 0xb9]),
        );

        expect(
            parseDiscoveryResponse(invalidChecksumPacket, {
                address: '192.168.55.46',
                port: 4000,
            }),
        ).to.equal(null);
        expect(
            parseDiscoveryResponse(nonResponsePacket, {
                address: '192.168.55.46',
                port: 4000,
            }),
        ).to.equal(null);
        expect(
            parseDiscoveryResponse(Buffer.from('FDFD02', 'hex'), {
                address: '192.168.55.46',
                port: 4000,
            }),
        ).to.equal(null);

        const invalidDeviceIdPacket = buildPacket(
            Buffer.from('NOT-A-DEVICE-ID!', 'ascii'),
            '',
            SikuFunction.Response,
            Buffer.from([0xfe, 0x10, 0x7c, ...Buffer.from('NOT-A-DEVICE-ID!', 'ascii')]),
        );
        expect(
            parseDiscoveryResponse(invalidDeviceIdPacket, {
                address: '192.168.55.46',
                port: 4000,
            }),
        ).to.equal(null);
    });

    it('discovers devices through the injected UDP socket without keeping the local broadcast echo', async () => {
        const discoveryPacket = buildDiscoveryPacket();
        const fakeSocket = new FakeUdpSocket(4000, socket => {
            socket.emit('message', Buffer.from(discoveryPacket), {
                address: '192.168.55.51',
                family: 'IPv4',
                port: 4000,
                size: discoveryPacket.length,
            });
            socket.emit('message', Buffer.from(discoveryResponseHex, 'hex'), {
                address: '192.168.55.46',
                family: 'IPv4',
                port: 4000,
                size: discoveryResponseHex.length / 2,
            });
        });

        const devices = await discoverDevices(
            {
                broadcastAddress: '255.255.255.255',
                timeoutMs: 1,
                preferredBindPort: 4000,
            },
            {
                bindSocketWithFallback: () => Promise.resolve(fakeSocket),
                timer: () => Promise.resolve(),
                getLocalIPv4Addresses: () => new Set(['192.168.55.51']),
                now: () => new Date('2026-04-17T00:00:00.000Z'),
            },
        );

        expect(fakeSocket.broadcastEnabled).to.equal(true);
        expect(fakeSocket.closed).to.equal(true);
        expect(fakeSocket.sentPackets).to.have.length(1);
        expect(fakeSocket.sentPackets[0].address).to.equal('255.255.255.255');
        expect(devices).to.deep.equal([
            {
                host: '192.168.55.46',
                port: 4000,
                deviceId: '001800354353530B',
                deviceTypeCode: 14,
                deviceTypeHex: '0E00',
                receivedAt: '2026-04-17T00:00:00.000Z',
            },
        ]);
    });

    it('sends multiple password candidates within one shared discovery window', async () => {
        const fakeSocket = new FakeUdpSocket(4000, socket => {
            socket.emit('message', Buffer.from(discoveryResponseHex, 'hex'), {
                address: '192.168.55.46',
                family: 'IPv4',
                port: 4000,
                size: discoveryResponseHex.length / 2,
            });
        });
        let timerCalls = 0;

        const devices = await discoverDevices(
            {
                broadcastAddress: '255.255.255.255',
                passwords: ['1111', '2222', '1111'],
                timeoutMs: 1,
            },
            {
                bindSocketWithFallback: () => Promise.resolve(fakeSocket),
                timer: () => {
                    timerCalls++;
                    return Promise.resolve();
                },
            },
        );

        expect(fakeSocket.sentPackets).to.have.length(2);
        expect(timerCalls).to.equal(1);
        expect(devices.map(device => device.deviceId)).to.deep.equal(['001800354353530B']);
    });

    it('rejects a discovery socket error after binding and always closes the socket', async () => {
        const fakeSocket = new FakeUdpSocket(4000, socket => {
            queueMicrotask(() => socket.emit('error', new Error('discovery interface failed')));
        });
        let thrownError: Error | undefined;

        try {
            await discoverDevices(
                {
                    broadcastAddress: '255.255.255.255',
                    timeoutMs: 10_000,
                },
                {
                    bindSocketWithFallback: () => Promise.resolve(fakeSocket),
                    timer: () => new Promise(() => undefined),
                },
            );
        } catch (error) {
            thrownError = error as Error;
        }

        expect(thrownError?.message).to.equal('discovery interface failed');
        expect(fakeSocket.closed).to.equal(true);
    });

    it('aborts an active discovery immediately and closes its socket', async () => {
        const fakeSocket = new FakeUdpSocket(4000);
        const controller = new AbortController();
        const discoveryPromise = discoverDevices(
            {
                broadcastAddress: '255.255.255.255',
                timeoutMs: 10_000,
                signal: controller.signal,
            },
            {
                bindSocketWithFallback: () => Promise.resolve(fakeSocket),
                timer: () => new Promise(() => undefined),
            },
        );

        await Promise.resolve();
        controller.abort();

        let thrownError: Error | undefined;
        try {
            await discoveryPromise;
        } catch (error) {
            thrownError = error as Error;
        }

        expect(thrownError?.name).to.equal('AbortError');
        expect(fakeSocket.closed).to.equal(true);
    });

    it('retries read requests after parse errors and returns the first valid response', async () => {
        const attemptResponses = [
            Buffer.from('FDFD02', 'hex'),
            buildPacket(
                Buffer.from('001800354353530B', 'ascii'),
                '1111',
                SikuFunction.Response,
                Buffer.from([0x01, 0x02]),
            ),
        ];
        const waitCalls: number[] = [];
        let callCount = 0;

        const packet = await readDevicePacket(
            {
                host: '192.168.55.46',
                deviceId: '001800354353530B',
                password: '1111',
                parameters: [{ parameter: 0x0001 }],
            },
            {
                requestOnce: () => Promise.resolve(attemptResponses[callCount++]),
                timer: timeoutMs => {
                    waitCalls.push(timeoutMs);
                    return Promise.resolve();
                },
            },
        );

        expect(callCount).to.equal(2);
        expect(waitCalls).to.deep.equal([200]);
        expect(packet.entries).to.have.length(1);
        expect(packet.entries[0].parameter).to.equal(0x0001);
        expect(decodeUnsignedLE(packet.entries[0].value)).to.equal(0x02);
    });

    it('retries after a response with an invalid checksum', async () => {
        const invalidChecksumPacket = buildPacket(
            Buffer.from('001800354353530B', 'ascii'),
            '1111',
            SikuFunction.Response,
            Buffer.from([0x01, 0x02]),
        );
        invalidChecksumPacket[invalidChecksumPacket.length - 1] ^= 0xff;

        const attemptResponses = [
            invalidChecksumPacket,
            buildPacket(
                Buffer.from('001800354353530B', 'ascii'),
                '1111',
                SikuFunction.Response,
                Buffer.from([0x01, 0x02]),
            ),
        ];
        const waitCalls: number[] = [];
        let callCount = 0;

        const packet = await readDevicePacket(
            {
                host: '192.168.55.46',
                deviceId: '001800354353530B',
                password: '1111',
                parameters: [{ parameter: 0x0001 }],
            },
            {
                requestOnce: () => Promise.resolve(attemptResponses[callCount++]),
                timer: timeoutMs => {
                    waitCalls.push(timeoutMs);
                    return Promise.resolve();
                },
            },
        );

        expect(callCount).to.equal(2);
        expect(waitCalls).to.deep.equal([200]);
        expect(packet.checksumValid).to.equal(true);
        expect(packet.functionCode).to.equal(SikuFunction.Response);
    });

    it('rejects stale responses with a different device id or parameter set', async () => {
        const responses = [
            buildPacket(
                Buffer.from('004500324353530B', 'ascii'),
                '1111',
                SikuFunction.Response,
                Buffer.from([0x01, 0x01]),
            ),
            buildPacket(
                Buffer.from('001800354353530B', 'ascii'),
                '1111',
                SikuFunction.Response,
                Buffer.from([0x02, 0x03]),
            ),
            buildPacket(
                Buffer.from('001800354353530B', 'ascii'),
                '1111',
                SikuFunction.Response,
                Buffer.from([0x01, 0x01]),
            ),
        ];
        const waits: number[] = [];
        let callCount = 0;

        const packet = await readDevicePacket(
            {
                host: '192.168.55.46',
                deviceId: '001800354353530B',
                password: '1111',
                parameters: [{ parameter: 0x0001 }],
            },
            {
                requestOnce: () => Promise.resolve(responses[callCount++]),
                timer: delay => {
                    waits.push(delay);
                    return Promise.resolve();
                },
            },
        );

        expect(callCount).to.equal(3);
        expect(waits).to.deep.equal([200, 500]);
        expect(packet.deviceIdText).to.equal('001800354353530B');
        expect(packet.entries.map(entry => entry.parameter)).to.deep.equal([0x0001]);
    });

    it('correlates response device ids case-insensitively', async () => {
        const packet = await readDevicePacket(
            {
                host: '192.168.55.46',
                deviceId: '001800354353530B',
                password: '1111',
                parameters: [{ parameter: 0x0001 }],
            },
            {
                requestOnce: () =>
                    Promise.resolve(
                        buildPacket(
                            Buffer.from('001800354353530b', 'ascii'),
                            '1111',
                            SikuFunction.Response,
                            Buffer.from([0x01, 0x01]),
                        ),
                    ),
            },
        );

        expect(packet.deviceIdText).to.equal('001800354353530b');
        expect(packet.entries.map(entry => entry.parameter)).to.deep.equal([0x0001]);
    });

    it('sends W-only commands once with function 0x02 and without waiting for an echo', async () => {
        const sentPackets: Buffer[] = [];

        await sendWriteOnlyDevicePacket(
            {
                host: '192.168.55.46',
                deviceId: '001800354353530B',
                password: '1111',
                parameters: [{ parameter: 0x0080, value: [0x01] }],
            },
            {
                sendOnce: (_host, _port, payload) => {
                    sentPackets.push(Buffer.from(payload));
                    return Promise.resolve();
                },
            },
        );

        expect(sentPackets).to.have.lengthOf(1);
        const packet = parsePacket(sentPackets[0]);
        expect(packet.functionCode).to.equal(SikuFunction.Write);
        expect(packet.entries.map(entry => entry.parameter)).to.deep.equal([0x0080]);
    });

    it('rejects unanswered UDP requests after the configured timeout and cleans up the socket', async () => {
        const fakeSocket = new FakeUdpSocket(0);
        let thrownError: Error | undefined;

        try {
            await readDevicePacket(
                {
                    host: '127.0.0.1',
                    deviceId: '001800354353530B',
                    password: '1111',
                    port: 4000,
                    localPort: 0,
                    timeoutMs: 20,
                    retryDelaysMs: [0],
                    parameters: [{ parameter: 0x0001 }],
                },
                {
                    bindRequestSocket: () => Promise.resolve(fakeSocket),
                },
            );
        } catch (error) {
            thrownError = error as Error;
        }

        expect(fakeSocket.sentPackets).to.have.length(1);
        expect(fakeSocket.closed).to.equal(true);
        expect(thrownError?.message).to.equal('UDP request to 127.0.0.1:4000 timed out after 20 ms');
        expect(() => fakeSocket.emit('error', new Error('late socket error'))).not.to.throw();
    });

    it('aborts an active UDP request immediately during adapter shutdown', async () => {
        const fakeSocket = new FakeUdpSocket(0);
        const controller = new AbortController();
        let thrownError: Error | undefined;

        const request = readDevicePacket(
            {
                host: '127.0.0.1',
                deviceId: '001800354353530B',
                password: '1111',
                port: 4000,
                localPort: 0,
                timeoutMs: 10_000,
                retryDelaysMs: [0],
                parameters: [{ parameter: 0x0001 }],
                signal: controller.signal,
            },
            {
                bindRequestSocket: () => Promise.resolve(fakeSocket),
            },
        );
        controller.abort();

        try {
            await request;
        } catch (error) {
            thrownError = error as Error;
        }

        expect(fakeSocket.closed).to.equal(true);
        expect(thrownError?.name).to.equal('AbortError');
    });

    it('uses the target port as local request port by default for read and write traffic', async () => {
        const observedLocalPorts: number[] = [];

        await readDevicePacket(
            {
                host: '192.168.55.46',
                deviceId: '001800354353530B',
                password: '1111',
                port: 4000,
                parameters: [{ parameter: 0x0001 }],
            },
            {
                requestOnce: (_host, _port, _payload, _timeoutMs, localPort) => {
                    observedLocalPorts.push(localPort);
                    return Promise.resolve(
                        buildPacket(
                            Buffer.from('001800354353530B', 'ascii'),
                            '1111',
                            SikuFunction.Response,
                            Buffer.from([0x01, 0x02]),
                        ),
                    );
                },
                timer: () => Promise.resolve(),
            },
        );

        await writeDevicePacket(
            {
                host: '192.168.55.46',
                deviceId: '001800354353530B',
                password: '1111',
                port: 4000,
                parameters: [{ parameter: 0x006f, value: [3, 4, 5] }],
            },
            {
                requestOnce: (_host, _port, _payload, _timeoutMs, localPort) => {
                    observedLocalPorts.push(localPort);
                    return Promise.resolve(
                        buildPacket(
                            Buffer.from('001800354353530B', 'ascii'),
                            '1111',
                            SikuFunction.Response,
                            Buffer.from([0xfe, 0x03, 0x6f, 0x03, 0x04, 0x05]),
                        ),
                    );
                },
                timer: () => Promise.resolve(),
            },
        );

        expect(observedLocalPorts).to.deep.equal([4000, 4000]);
    });

    it('writes RTC values via function 0x03 and validates the response', async () => {
        const packet = await writeDevicePacket(
            {
                host: '192.168.55.46',
                deviceId: '001800354353530B',
                password: '1111',
                parameters: [
                    { parameter: 0x006f, value: [3, 4, 5] },
                    { parameter: 0x0070, value: [17, 5, 4, 26] },
                ],
            },
            {
                requestOnce: () =>
                    Promise.resolve(
                        buildPacket(
                            Buffer.from('001800354353530B', 'ascii'),
                            '1111',
                            SikuFunction.Response,
                            Buffer.from([0xfe, 0x03, 0x6f, 0x03, 0x04, 0x05, 0xfe, 0x04, 0x70, 0x11, 0x05, 0x04, 0x1a]),
                        ),
                    ),
                timer: () => Promise.resolve(),
            },
        );

        expect(packet.functionCode).to.equal(SikuFunction.Response);
        expect(packet.entries.map(entry => entry.parameter)).to.deep.equal([0x006f, 0x0070]);
    });

    for (const [second, day, success] of [
        [3, 17, true],
        [4, 17, true],
        [20, 17, false],
        [3, 18, false],
    ] as const) {
        it(`verifies RTC echo by reading back second ${second}, day ${day}`, async () => {
            const deviceId = '001800354353530B';
            const calls: number[] = [];
            const target = new Date(2026, 3, 17, 5, 4, 3);
            let result: Date | undefined;
            try {
                result = await synchronizeRtc(
                    { host: 'localhost', deviceId, password: '1111' },
                    {
                        requestOnce: (_host, _port, payload) => {
                            calls.push(parsePacket(payload).functionCode);
                            return Promise.resolve(
                                buildPacket(
                                    Buffer.from(deviceId),
                                    '1111',
                                    SikuFunction.Response,
                                    Buffer.from([
                                        0xfe,
                                        3,
                                        0x6f,
                                        calls.length === 1 ? 5 : second,
                                        4,
                                        5,
                                        0xfe,
                                        4,
                                        0x70,
                                        calls.length === 1 ? 17 : day,
                                        5,
                                        4,
                                        26,
                                        ...(calls.length === 2 ? [1, 1] : []),
                                    ]),
                                ),
                            );
                        },
                    },
                    () => target,
                );
            } catch (error) {
                expect(String(error)).to.contain('mismatch');
            }
            expect(calls).to.deep.equal([SikuFunction.ReadWrite, SikuFunction.Read]);
            expect(result).to.equal(success ? target : undefined);
        });
    }

    for (const lateEcho of [false, true]) {
        it(`never resends a timed-out RTC write (late echo: ${lateEcho})`, async () => {
            const deviceId = '001800354353530B';
            const calls: number[] = [];
            const target = new Date(2026, 3, 17, 5, 4, 3);
            let result: Date | undefined;
            try {
                result = await synchronizeRtc(
                    { host: 'localhost', deviceId, password: '1111' },
                    {
                        requestOnce: (_host, _port, payload) => {
                            calls.push(parsePacket(payload).functionCode);
                            if (calls.length === 1) {
                                return Promise.reject(new RequestTimeoutError());
                            }
                            const data = [0xfe, 3, 0x6f, 3, 4, 5, 0xfe, 4, 0x70, 17, 5, 4, 26];
                            if (!lateEcho) {
                                data.push(1, 1);
                            }
                            return Promise.resolve(
                                buildPacket(Buffer.from(deviceId), '1111', SikuFunction.Response, Buffer.from(data)),
                            );
                        },
                    },
                    () => target,
                );
            } catch (error) {
                expect(String(error)).to.contain('missing parameter 0x0001');
            }
            expect(calls).to.deep.equal([SikuFunction.ReadWrite, SikuFunction.Read]);
            expect(result).to.equal(lateEcho ? undefined : target);
        });
    }

    it('rejects write responses that do not echo the requested values', async () => {
        let thrownError: Error | undefined;

        try {
            await writeDevicePacket(
                {
                    host: '192.168.55.46',
                    deviceId: '001800354353530B',
                    password: '1111',
                    parameters: [{ parameter: 0x006f, value: [3, 4, 5] }],
                },
                {
                    requestOnce: () =>
                        Promise.resolve(
                            buildPacket(
                                Buffer.from('001800354353530B', 'ascii'),
                                '1111',
                                SikuFunction.Response,
                                Buffer.from([0xfe, 0x03, 0x6f, 0x04, 0x04, 0x05]),
                            ),
                        ),
                    timer: () => Promise.resolve(),
                },
            );
        } catch (error) {
            thrownError = error as Error;
        }

        expect(thrownError?.message).to.equal('Write response mismatch for parameter 0x006f from 192.168.55.46');
    });

    it('throws the last network error once all retries are exhausted', async () => {
        const errors = [new Error('timeout #1'), new Error('timeout #2'), new Error('timeout #3')];
        const waitCalls: number[] = [];
        let callCount = 0;
        let thrownError: Error | undefined;

        try {
            await readDevicePacket(
                {
                    host: '192.168.55.46',
                    deviceId: '001800354353530B',
                    password: '1111',
                    parameters: [{ parameter: 0x0001 }],
                },
                {
                    requestOnce: () => Promise.reject(errors[callCount++]),
                    timer: timeoutMs => {
                        waitCalls.push(timeoutMs);
                        return Promise.resolve();
                    },
                },
            );
        } catch (error) {
            thrownError = error as Error;
        }

        expect(callCount).to.equal(3);
        expect(waitCalls).to.deep.equal([200, 500]);
        expect(thrownError?.message).to.equal('timeout #3');
    });
});
