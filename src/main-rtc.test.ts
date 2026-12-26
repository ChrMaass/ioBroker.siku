import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import { Module } from 'node:module';
import { setImmediate } from 'node:timers/promises';
import { expect } from 'chai';
import { createSandbox } from 'sinon';
import { SIKU_PARAMETER_RTC_CALENDAR, SIKU_PARAMETER_RTC_TIME, SikuFunction } from './lib/siku-constants';
import type { SikuOperationCoordinator } from './lib/siku-operation-queue';
import { buildPacket, buildWritePayload, parsePacket, type ParsedSikuPacket } from './lib/siku-protocol';
import { normalizeConfiguredDevice, type SikuRuntimeDeviceConfig } from './lib/siku-runtime';
import { encodeRtcCalendar, encodeRtcTime } from './lib/siku-time';

class FakeAdapter extends EventEmitter {
    public readonly config = { timeSyncThresholdSec: 10 };
    public readonly log = { debug: () => undefined, info: () => undefined, warn: () => undefined };
    public readonly states = new Map<string, { value: ioBroker.StateValue; ack: boolean }>();

    public setStateChangedAsync(id: string, value: ioBroker.StateValue, ack: boolean): Promise<void> {
        this.states.set(id, { value, ack });
        return Promise.resolve();
    }
}

interface RtcAdapter extends FakeAdapter {
    operationCoordinator: SikuOperationCoordinator;
    runTimeCheckForDevice(
        device: SikuRuntimeDeviceConfig,
        trigger: 'manual',
    ): Promise<{ synced: boolean; syncedAt: string | null; error?: string }>;
}

function createAdapter(): RtcAdapter {
    // Load the compact-mode factory with an offline controller, independently of main.test.ts.
    const main = require.resolve('./main');
    const core = require.resolve('@iobroker/adapter-core');
    const originals = [main, core].map(path => [path, require.cache[path]] as const);
    try {
        delete require.cache[main];
        require.cache[core] = Object.assign(new Module(core), { loaded: true, exports: { Adapter: FakeAdapter } });
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const factory = require('./main') as () => RtcAdapter;
        return factory();
    } finally {
        for (const [path, original] of originals) {
            if (original) {
                require.cache[path] = original;
            } else {
                delete require.cache[path];
            }
        }
    }
}

describe('SIKU RTC dispatch', () => {
    const sandbox = createSandbox();
    afterEach(() => sandbox.restore());

    it('uses the time after both queues clear for the RTC packet and lastTimeSync', async () => {
        const adapter = createAdapter();
        const device = normalizeConfiguredDevice({ id: '0000000000000001', host: '127.0.0.1' }, 0);
        const deviceGate = Promise.withResolvers<void>();
        const networkGate = Promise.withResolvers<void>();
        const checkedAt = new Date(2026, 3, 17, 23, 59, 40);
        const dispatchedAt = new Date(2026, 3, 18, 0, 0, 5, 321);
        const clock = sandbox.useFakeTimers({ now: checkedAt.getTime(), toFake: ['Date'] });
        const packets: ParsedSikuPacket[] = [];

        sandbox.stub(dgram, 'createSocket').callsFake(() => {
            const socket = new EventEmitter();
            return Object.assign(socket, {
                bind: () => socket.emit('listening'),
                close: () => undefined,
                send: (payload: Buffer, port: number, address: string, callback: (error: null) => void) => {
                    const packet = parsePacket(payload);
                    packets.push(packet);
                    let data: Buffer;
                    if (packet.functionCode === SikuFunction.Read) {
                        // Queue intervening device work behind the read, ahead of the correction.
                        void adapter.operationCoordinator.enqueueDevice(device.id, () => deviceGate.promise);
                        data = Buffer.from([0xfe, 3, 0x6f, 40, 58, 23, 0xfe, 4, 0x70, 17, 5, 4, 26]);
                    } else {
                        data = buildWritePayload(packet.entries);
                        // Acknowledgement time must not become the recorded sync time either.
                        clock.setSystemTime(dispatchedAt.getTime() + 4_000);
                    }
                    callback(null);
                    const response = buildPacket(device.id, device.password, SikuFunction.Response, data);
                    socket.emit('message', response, { address, port });
                },
            }) as unknown as dgram.Socket;
        });

        const check = adapter.runTimeCheckForDevice(device, 'manual');
        await setImmediate();
        expect(packets.map(packet => packet.functionCode)).to.deep.equal([SikuFunction.Read]);

        void adapter.operationCoordinator.enqueueNetwork(() => networkGate.promise);
        clock.setSystemTime(checkedAt.getTime() + 10_000);
        deviceGate.resolve();
        await setImmediate();
        expect(packets).to.have.length(1);

        // Cross midnight in the network queue so the calendar must also be sampled at dispatch.
        clock.setSystemTime(dispatchedAt.getTime());
        networkGate.resolve();
        const result = await check;
        expect(result, result.error).to.include({ synced: true, syncedAt: dispatchedAt.toISOString() });
        expect(packets.map(packet => packet.functionCode)).to.deep.equal([SikuFunction.Read, SikuFunction.ReadWrite]);
        expect(packets[1].entries.map(({ parameter, value }) => ({ parameter, value }))).to.deep.equal([
            { parameter: SIKU_PARAMETER_RTC_TIME, value: encodeRtcTime(dispatchedAt) },
            { parameter: SIKU_PARAMETER_RTC_CALENDAR, value: encodeRtcCalendar(dispatchedAt) },
        ]);
        expect(adapter.states.get(`${device.objectId}.diagnostics.lastTimeSync`)).to.deep.equal({
            value: dispatchedAt.toISOString(),
            ack: true,
        });
    });
});
