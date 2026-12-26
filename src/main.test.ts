import { EventEmitter } from 'node:events';
import { mock, type Mock } from 'node:test';
import { expect } from 'chai';
import { SIKU_PARAMETER_POWER, SIKU_PARAMETER_SCHEDULE, SikuFunction } from './lib/siku-constants';
import * as network from './lib/siku-network';
import {
    buildPacket,
    buildWritePayload,
    parsePacket,
    type ParsedSikuPacket,
    type SikuWriteRequestEntry,
} from './lib/siku-protocol';
import { buildScheduleReadRequestChunks } from './lib/siku-schedule';
import type { SikuRuntimeDeviceConfig } from './lib/siku-runtime';

interface ModuleLoader {
    _load(request: string, parent: unknown, isMain: boolean): unknown;
}

interface FakeAdapterOptions {
    name?: string;
    config?: Partial<ioBroker.AdapterConfig>;
}

class FakeAdapter extends EventEmitter {
    public readonly namespace = 'siku.0';
    public readonly language = 'en';
    public readonly name: string;
    public readonly config: ioBroker.AdapterConfig;
    public readonly log = {
        debug: (_message: string): void => undefined,
        info: (_message: string): void => undefined,
        warn: (_message: string): void => undefined,
        error: (_message: string): void => undefined,
    };

    public constructor(options: FakeAdapterOptions = {}) {
        super();
        this.name = options.name ?? 'siku';
        this.config = {
            pollIntervalSec: 30,
            discoveryBroadcastAddress: '255.255.255.255',
            timeCheckIntervalHours: 24,
            timeSyncThresholdSec: 10,
            devices: [],
            devicePasswords: [],
            ...options.config,
        };
    }

    public setTimeout(callback: () => void, delay: number): ioBroker.Timeout {
        return setTimeout(callback, delay) as unknown as ioBroker.Timeout;
    }

    public clearTimeout(handle: ioBroker.Timeout): void {
        clearTimeout(handle as unknown as NodeJS.Timeout);
    }

    public setInterval(callback: () => void, delay: number): ioBroker.Interval {
        return setInterval(callback, delay) as unknown as ioBroker.Interval;
    }

    public clearInterval(handle: ioBroker.Interval): void {
        clearInterval(handle as unknown as NodeJS.Timeout);
    }
}

// main.ts intentionally exports the compact-mode factory via CommonJS. Replace adapter-core
// before loading it so lifecycle orchestration can be tested without a running ioBroker host.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const moduleLoader = require('node:module') as ModuleLoader;
const originalLoad = moduleLoader._load;
moduleLoader._load = (request, parent, isMain) =>
    request === '@iobroker/adapter-core'
        ? { Adapter: FakeAdapter, EXIT_CODES: { START_IMMEDIATELY_AFTER_STOP: 12 } }
        : originalLoad(request, parent, isMain);
// eslint-disable-next-line @typescript-eslint/no-require-imports
const createAdapter = require('./main') as (options?: FakeAdapterOptions) => unknown;
moduleLoader._load = originalLoad;

function createRuntimeDevice(id = '001800354353530B'): SikuRuntimeDeviceConfig {
    return {
        id,
        host: '192.168.55.46',
        name: 'Test fan',
        password: '1111',
        enabled: true,
        discoveredType: '',
        lastSeen: '',
        objectId: `devices.${id}`,
    };
}

describe('SIKU device writes', () => {
    let adapter: {
        runtimeDevices: Map<string, SikuRuntimeDeviceConfig>;
        onStateChange: (id: string, state: Pick<ioBroker.State, 'val' | 'ack'>) => Promise<void>;
        pollSingleDevice: (device: SikuRuntimeDeviceConfig, trigger: 'startup') => Promise<boolean>;
        setStateChangedAsync: (id: string, value: ioBroker.StateValue, ack: boolean) => Promise<void>;
        getStateAsync: (id: string) => Promise<ioBroker.State | null>;
    };
    let device: SikuRuntimeDeviceConfig;
    let other: SikuRuntimeDeviceConfig;
    let states: Map<string, ioBroker.StateValue>;
    let read: Mock<typeof network.readDevicePacket>;
    let write: Mock<typeof network.writeDevicePacket>;
    let button: Mock<typeof network.sendWriteOnlyDevicePacket>;

    function response(id: string, entries: SikuWriteRequestEntry[]): Promise<ParsedSikuPacket> {
        return Promise.resolve(parsePacket(buildPacket(id, '', SikuFunction.Response, buildWritePayload(entries))));
    }

    // Stub only the UDP boundary so both the per-device and the shared network queues run normally.
    beforeEach(() => {
        device = createRuntimeDevice('AAAAAAAAAAAAAAAA');
        other = createRuntimeDevice('BBBBBBBBBBBBBBBB');
        adapter = createAdapter() as typeof adapter;
        adapter.runtimeDevices.set(device.id, device);
        adapter.runtimeDevices.set(other.id, other);

        read = mock.method(network, 'readDevicePacket', ({ deviceId, parameters }: network.SikuReadDeviceOptions) => {
            if (parameters[0].parameter !== SIKU_PARAMETER_SCHEDULE) {
                return response(deviceId, [{ parameter: SIKU_PARAMETER_POWER, value: [0] }]);
            }
            return response(
                deviceId,
                parameters.map(({ parameter, requestValue }) => ({
                    parameter,
                    value: [...requestValue!, 1, 0, 30, 8],
                })),
            );
        });
        write = mock.method(network, 'writeDevicePacket', (options: network.SikuWriteDeviceOptions) =>
            response(options.deviceId, options.parameters),
        );
        button = mock.method(network, 'sendWriteOnlyDevicePacket', () => Promise.resolve());

        states = new Map();
        adapter.getStateAsync = id =>
            Promise.resolve({ val: states.get(id) ?? 0, ack: true, q: 0, ts: 0, lc: 0, from: 'system.adapter.siku.0' });
        adapter.setStateChangedAsync = (id, value, ack) => {
            if (ack) {
                states.set(id, value);
            }
            return Promise.resolve();
        };
    });

    afterEach(() => mock.reset());

    function pauseNextUpdate(relativeId: string): { paused: Promise<void>; resume: () => void } {
        const paused = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        const save = adapter.setStateChangedAsync;
        adapter.setStateChangedAsync = async (id, value, ack) => {
            if (id === `${device.objectId}.${relativeId}`) {
                adapter.setStateChangedAsync = save;
                paused.resolve();
                await resume.promise;
            }
            await save(id, value, ack);
        };
        return { paused: paused.promise, resume: resume.resolve };
    }

    function change(target: SikuRuntimeDeviceConfig, id: string, val: ioBroker.StateValue): Promise<void> {
        return adapter.onStateChange(`siku.0.${target.objectId}.${id}`, { val, ack: false });
    }

    it('ignores control, reset and schedule commands for a disabled device without device or state access', async () => {
        device.enabled = false;
        await change(device, 'control.power', true);
        await change(device, 'control.resetFilterTimer', true);
        await change(device, 'schedule.monday.p1.speed', 2);

        expect([write.mock.callCount(), button.mock.callCount(), read.mock.callCount()]).to.deep.equal([0, 0, 0]);
        expect(states.size).to.equal(0);
    });

    for (const [id, value] of [
        ['control.power', true],
        ['schedule.monday.p1.speed', 3],
    ] as const) {
        it(`holds only this device's queue until the poll has applied ${id}`, async () => {
            const { paused, resume } = pauseNextUpdate(id);
            const poll = adapter.pollSingleDevice(device, 'startup');
            await paused;
            const readsBeforeEdit = read.mock.callCount();
            const pending = change(device, id, value);
            await change(other, 'control.power', true);
            const sentWhilePaused = write.mock.calls.map(call => call.arguments[0].deviceId);
            const readsWhilePaused = read.mock.callCount();
            resume();

            expect(await poll).to.equal(true);
            await pending;
            expect(readsWhilePaused).to.equal(readsBeforeEdit);
            expect(
                read.mock.calls.slice(readsBeforeEdit).map(call => call.arguments[0].parameters.length),
            ).to.deep.equal(id.startsWith('schedule.') ? [1, 2, 10] : []);
            expect(states.get(`${device.objectId}.${id}`)).to.equal(value);
            expect(states.get(`${other.objectId}.control.power`)).to.equal(true);
            expect(sentWhilePaused).to.deep.equal([other.id]);
        });
    }

    it('finishes applying the schedule read-back after a failed write before the next edit', async () => {
        const speed = 'schedule.monday.p1.speed';
        await adapter.pollSingleDevice(device, 'startup');
        write.mock.mockImplementationOnce(() => Promise.reject(new Error('write timeout')));
        const { paused, resume } = pauseNextUpdate(speed);
        const failed = change(device, speed, 2);
        await paused;
        const readsBeforeEdit = read.mock.callCount();
        const pending = change(device, speed, 3);
        await change(other, 'control.power', true);
        const sentWhilePaused = write.mock.calls.map(call => call.arguments[0].deviceId);
        const readsWhilePaused = read.mock.callCount();
        resume();

        await Promise.all([failed, pending]);
        expect(readsWhilePaused).to.equal(readsBeforeEdit);
        // A timed-out write must be cross-checked against the entire day on the next command.
        expect(read.mock.calls.slice(readsBeforeEdit).map(call => call.arguments[0].parameters.length)).to.deep.equal([
            1, 2, 10,
        ]);
        const selectors = read.mock.calls.at(-1)!.arguments[0].parameters.map(p => [...p.requestValue!]);
        expect(selectors.slice(0, 4)).to.deep.equal([
            [1, 1],
            [1, 2],
            [1, 3],
            [1, 4],
        ]);
        expect(selectors.slice(4).map(([day]) => day)).to.deep.equal([2, 3, 4, 5, 6, 7]);
        expect(states.get(`${device.objectId}.${speed}`)).to.equal(3);
        expect(sentWhilePaused).to.deep.equal([device.id, other.id]);
    });
});

describe('SIKU schedule synchronization', () => {
    let readPacket: Mock<typeof network.readDevicePacket>;
    let writePacket: Mock<typeof network.writeDevicePacket>;
    const device = createRuntimeDevice();
    const prefix = device.objectId;
    const stateId = `siku.0.${prefix}.schedule.monday.p1`;
    const [first, second] = buildScheduleReadRequestChunks().map(chunk =>
        chunk.map(({ requestValue }) => Buffer.from([...requestValue, 2, 0, 15, 8])),
    );

    function responseBytes(...periods: Buffer[]): Buffer {
        const payload = buildWritePayload(periods.map(value => ({ parameter: SIKU_PARAMETER_SCHEDULE, value })));
        return buildPacket(device.id, device.password, SikuFunction.Response, payload);
    }

    function response(...periods: Buffer[]): ParsedSikuPacket {
        return parsePacket(responseBytes(...periods));
    }

    interface ScheduleAdapter {
        runtimeDevices: Map<string, SikuRuntimeDeviceConfig>;
        lastScheduleRefreshMs: Map<string, number>;
        getStateAsync: () => Promise<ioBroker.State>;
        setStateChangedAsync: (id: string, value: ioBroker.StateValue) => Promise<void>;
        pollSingleDevice: (device: SikuRuntimeDeviceConfig, trigger: 'startup') => Promise<boolean>;
        onStateChange: (id: string, state: Partial<ioBroker.State>) => Promise<void>;
    }

    function setup(...packets: ParsedSikuPacket[]): {
        adapter: ScheduleAdapter;
        states: Map<string, ioBroker.StateValue>;
        scheduleIds: () => string[];
    } {
        readPacket = mock.method(network, 'readDevicePacket', () => {
            const packet = packets.shift();
            return packet ? Promise.resolve(packet) : Promise.reject(new Error('Unexpected read'));
        });
        writePacket = mock.method(network, 'writeDevicePacket', ({ parameters }: network.SikuWriteDeviceOptions) =>
            Promise.resolve(response(Buffer.from(parameters[0].value))),
        );
        const adapter = createAdapter() as ScheduleAdapter;
        adapter.runtimeDevices.set(device.id, device);
        adapter.getStateAsync = () =>
            Promise.resolve({ val: 0, ack: true, q: 32, ts: 0, lc: 0, from: 'system.adapter.siku.0' });
        const states = new Map<string, ioBroker.StateValue>();
        adapter.setStateChangedAsync = (id, value) => {
            states.set(id, value);
            return Promise.resolve();
        };
        const scheduleIds = (): string[] => [...states.keys()].filter(id => id.startsWith(`${prefix}.schedule.`));
        return { adapter, states, scheduleIds };
    }

    afterEach(() => mock.reset());

    it('keeps the base poll but publishes no schedule or success timestamp for a repeated first chunk', async () => {
        const { adapter, states, scheduleIds } = setup(response(), response(...first), response(...first));

        expect(await adapter.pollSingleDevice(device, 'startup')).to.equal(true);
        expect(scheduleIds()).to.have.lengthOf(0);
        expect(adapter.lastScheduleRefreshMs.has(device.id)).to.equal(false);
        expect(states.has(`${prefix}.diagnostics.lastScheduleRead`)).to.equal(false);
        expect(states.get(`${prefix}.diagnostics.lastError`)).to.contain('Schedule read:');
    });

    it('publishes all 84 states and the refresh timestamp for a complete out-of-order schedule', async () => {
        const { adapter, states, scheduleIds } = setup(
            response(),
            response(...first.slice().reverse()),
            response(...second),
        );

        expect(await adapter.pollSingleDevice(device, 'startup')).to.equal(true);
        expect(scheduleIds()).to.have.lengthOf(84);
        expect(adapter.lastScheduleRefreshMs.has(device.id)).to.equal(true);
        expect(states.has(`${prefix}.diagnostics.lastScheduleRead`)).to.equal(true);
    });

    it('reads the target period instead of using acknowledged q=32 defaults for sibling fields', async () => {
        const { adapter, states } = setup();
        readPacket.mock.mockImplementation(({ parameters }) =>
            Promise.resolve(
                response(
                    ...parameters.map(({ requestValue }) => Buffer.from([...requestValue!, 2, 0, 15, 8])).reverse(),
                ),
            ),
        );
        const expected = Buffer.from([1, 1, 2, 0, 30, 8]);

        await adapter.onStateChange(`${stateId}.endMinute`, { val: 30, ack: false });

        expect(writePacket.mock.calls[0].arguments[0].parameters).to.deep.equal([
            { parameter: 0x0077, value: expected },
        ]);
        expect(readPacket.mock.calls[0].arguments[0].parameters).to.deep.equal([
            { parameter: 0x0077, valueSize: 2, requestValue: Buffer.from([1, 1]) },
        ]);
        expect(states.get(`${prefix}.schedule.monday.p1.endMinute`)).to.equal(30);
        expect(adapter.lastScheduleRefreshMs.has(device.id)).to.equal(false);
    });

    it('does not write with a different period or publish an incomplete recovery read', async () => {
        const { adapter, states, scheduleIds } = setup(response(first[1]), response(...first), response(...first));

        await adapter.onStateChange(`${stateId}.speed`, { val: 3, ack: false });

        expect(writePacket.mock.callCount()).to.equal(0);
        expect(readPacket.mock.callCount()).to.equal(3);
        expect(scheduleIds()).to.have.lengthOf(0);
        expect(adapter.lastScheduleRefreshMs.has(device.id)).to.equal(false);
        expect(states.has(`${prefix}.diagnostics.lastScheduleRead`)).to.equal(false);
        expect(states.get(`${prefix}.diagnostics.lastError`)).to.contain('Write:');
    });

    it('restores a verified week after the period read fails without replaying the requested edit', async () => {
        const { adapter, states, scheduleIds } = setup(response(), response(...first), response(...second));
        await adapter.onStateChange(`${stateId}.speed`, { val: 3, ack: false });

        expect(writePacket.mock.callCount()).to.equal(0);
        expect(scheduleIds()).to.have.lengthOf(84);
        expect(states.get(`${prefix}.schedule.monday.p1.speed`)).to.equal(2);
        expect(states.has(`${prefix}.diagnostics.lastScheduleRead`)).to.equal(true);
        expect(states.get(`${prefix}.diagnostics.lastError`)).to.contain('Write:');
    });

    function simulatePeriod(
        delayedReplies: number,
        afterWrites: number,
        lostEchoes: number[] = [],
    ): {
        edit: (field: string, val: number) => Promise<void>;
        setExternalHour: (hour: number) => void;
        poll: () => Promise<boolean>;
        states: Map<string, ioBroker.StateValue>;
        writes: Buffer[];
    } {
        const { readDevicePacket, writeDevicePacket } = network;
        const { adapter, states } = setup();
        let current = Buffer.from([1, 1, 1, 0xab, 15, 8]);
        const firstReplies = new Map<number, Buffer>();
        const writes: Buffer[] = [];

        // Exercise both real UDP paths. Deliver exact copies of earlier replies
        // before fresh packets of the same size, with the requested periods in reverse order.
        class PeriodSocket extends EventEmitter {
            public send(payload: Buffer, port: number, address: string, callback: (error: Error | null) => void): void {
                const { entries, functionCode } = parsePacket(payload);
                callback(null);
                if (functionCode === SikuFunction.ReadWrite) {
                    // The device applies the write even when its reply is lost.
                    current = Buffer.from(entries[0].value);
                    writes.push(current);
                    if (!lostEchoes.includes(writes.length)) {
                        this.emit('message', responseBytes(current), { address, port });
                    }
                    return;
                }
                const periods = entries.map(({ value }) =>
                    value.equals(current.subarray(0, 2)) ? current : Buffer.from([...value, 2, 0, 30, 11]),
                );
                const fresh = responseBytes(...periods.reverse());
                if (writes.length === 0) {
                    firstReplies.set(entries.length, fresh);
                }
                const old = firstReplies.get(entries.length);
                if (writes.length === afterWrites && old && delayedReplies > 0) {
                    delayedReplies--;
                    firstReplies.delete(entries.length);
                    this.emit('message', old, { address, port });
                }
                this.emit('message', fresh, { address, port });
            }

            public close(): void {
                this.removeAllListeners();
            }
        }

        const sockets = { bindRequestSocket: () => Promise.resolve(new PeriodSocket()) };
        readPacket.mock.mockImplementation(options =>
            options.parameters[0].parameter === SIKU_PARAMETER_SCHEDULE
                ? readDevicePacket(options, sockets)
                : Promise.resolve(response()),
        );
        writePacket.mock.mockImplementation(options => {
            const timeoutMs = lostEchoes.includes(writes.length + 1) ? 5 : options.timeoutMs;
            return writeDevicePacket({ ...options, timeoutMs }, sockets);
        });
        const edit = (field: string, val: number): Promise<void> =>
            adapter.onStateChange(`${stateId}.${field}`, { val, ack: false });
        const setExternalHour = (hour: number): void => {
            current = Buffer.from(current);
            current[5] = hour;
        };
        return { edit, setExternalHour, poll: () => adapter.pollSingleDevice(device, 'startup'), states, writes };
    }

    async function editAdjacentFields(
        delayedReplies: number,
        repeatSpeed = false,
    ): Promise<Map<string, ioBroker.StateValue>> {
        const { edit, states } = simulatePeriod(delayedReplies, repeatSpeed ? 2 : 1);
        const edits = [edit('speed', 3), edit('endHour', 9)];
        if (repeatSpeed) {
            edits.push(edit('speed', 2));
        }
        await Promise.all(edits);
        return states;
    }

    for (const delayedReplies of [0, 1]) {
        it(`preserves the first edit when changing the same period again (delayed replies: ${delayedReplies})`, async () => {
            await editAdjacentFields(delayedReplies);

            expect(writePacket.mock.calls.map(call => call.arguments[0].parameters[0].value)).to.deep.equal([
                Buffer.from([1, 1, 3, 0xab, 15, 8]),
                Buffer.from([1, 1, 3, 0xab, 15, 9]),
            ]);
            expect(readPacket.mock.calls.map(call => call.arguments[0].parameters.length)).to.deep.equal(
                delayedReplies ? [1, 2, 10, 1, 2, 3, 10] : [1, 2, 10, 1, 2, 10],
            );
        });
    }

    it('rejects a delayed pair of replies from the previous field and recovers without a second write', async () => {
        const states = await editAdjacentFields(2);
        expect(writePacket.mock.callCount()).to.equal(1);
        expect(states.get(`${prefix}.schedule.monday.p1.speed`)).to.equal(3);
        expect(states.get(`${prefix}.schedule.monday.p1.endHour`)).to.equal(8);
        expect(states.get(`${prefix}.diagnostics.lastScheduleRead`)).to.be.a('string');
        expect(states.get(`${prefix}.diagnostics.lastError`)).to.contain('Unexpected or duplicate schedule period');
    });

    for (const delayedReplies of [0, 1, 2]) {
        it(`keeps the confirmed hour across speed → hour → speed (${delayedReplies} delayed replies)`, async () => {
            const states = await editAdjacentFields(delayedReplies, true);
            const writes = writePacket.mock.calls.map(call => [...call.arguments[0].parameters[0].value]);
            const expected = [
                [1, 1, 3, 0xab, 15, 8],
                [1, 1, 3, 0xab, 15, 9],
            ];
            if (delayedReplies < 2) {
                expected.push([1, 1, 2, 0xab, 15, 9]);
            }
            expect(writes).to.deep.equal(expected);
            expect(states.get(`${prefix}.schedule.monday.p1.endHour`)).to.equal(9);
            expect(states.get(`${prefix}.schedule.monday.p1.speed`)).to.equal(delayedReplies === 2 ? 3 : 2);
            if (delayedReplies === 2) {
                expect(readPacket.mock.calls.map(call => call.arguments[0].parameters.length)).to.deep.equal([
                    1, 2, 10, 1, 2, 10, 1, 2, 10, 16, 12,
                ]);
                expect(states.get(`${prefix}.diagnostics.lastError`)).to.contain('Conflicting schedule responses');
                expect(states.get(`${prefix}.diagnostics.lastScheduleRead`)).to.be.a('string');
            }
        });
    }

    it('does not replay a conflicting edit and accepts an external change on a new command after resync', async () => {
        const { adapter, states } = setup();
        let current = Buffer.from([1, 1, 1, 0xab, 15, 8]);
        readPacket.mock.mockImplementation(({ parameters }) =>
            Promise.resolve(
                response(
                    ...parameters.map(({ requestValue }) =>
                        Buffer.from(requestValue!).equals(current.subarray(0, 2))
                            ? current
                            : Buffer.from([...requestValue!, 2, 0, 30, 11]),
                    ),
                ),
            ),
        );
        await adapter.onStateChange(`${stateId}.speed`, { val: 3, ack: false });
        current = Buffer.from([1, 1, 3, 0xcd, 20, 10]);
        await adapter.onStateChange(`${stateId}.speed`, { val: 2, ack: false });
        expect(writePacket.mock.callCount()).to.equal(1);
        expect(states.get(`${prefix}.schedule.monday.p1.endHour`)).to.equal(10);
        expect(states.get(`${prefix}.diagnostics.lastError`)).to.contain('last confirmed');

        await adapter.onStateChange(`${stateId}.speed`, { val: 2, ack: false });
        expect(writePacket.mock.callCount()).to.equal(2);
        expect(writePacket.mock.calls[1].arguments[0].parameters[0].value).to.deep.equal(
            Buffer.from([1, 1, 2, 0xcd, 20, 10]),
        );
        expect(states.get(`${prefix}.diagnostics.lastError`)).to.equal('');
    });

    for (const previousEcho of [false, true]) {
        it(`protects the recovered hour after a lost write echo (previous echo: ${previousEcho})`, async () => {
            const count = previousEcho ? 3 : 2;
            const { edit, states, writes } = simulatePeriod(2, count, previousEcho ? [3] : [1, 2]);
            await edit('speed', 3);
            if (previousEcho) {
                // Return to the original bytes so both delayed replies match the last good echo.
                await edit('speed', 1);
            }
            await edit('endHour', 9);
            const speed = previousEcho ? 1 : 3;
            expect(writes).to.have.lengthOf(count);
            expect(writes.at(-1)).to.deep.equal(Buffer.from([1, 1, speed, 0xab, 15, 9]));
            expect(writePacket.mock.calls.at(-1)?.arguments[0].retryDelaysMs).to.deep.equal([0]);
            expect(states.get(`${prefix}.diagnostics.lastError`)).to.contain('timed out');
            expect(states.get(`${prefix}.diagnostics.lastScheduleRead`)).to.be.a('string');
            expect(states.get(`${prefix}.schedule.monday.p1.endHour`)).to.equal(9);

            await edit('speed', 2);
            expect(writes).to.have.lengthOf(count);
            expect(states.get(`${prefix}.diagnostics.lastError`)).to.contain('Conflicting schedule responses');
            expect(states.get(`${prefix}.schedule.monday.p1.speed`)).to.equal(speed);
            expect(states.get(`${prefix}.schedule.monday.p1.endHour`)).to.equal(9);

            // Only a new command with an independently corroborated basis may write.
            await edit('speed', 2);
            expect(writes).to.have.lengthOf(count + 1);
            expect(writes.at(-1)).to.deep.equal(Buffer.from([1, 1, 2, 0xab, 15, 9]));
            expect(states.get(`${prefix}.diagnostics.lastError`)).to.equal('');
        });
    }

    for (const [observation, copies] of [
        ['poll', 2],
        ['recovery', 2],
        ['none', 2],
        ['poll', 3],
        ['recovery', 3],
        ['none', 3],
    ] as const) {
        it(`preserves an external hour despite replies matching the last echo (${observation}, ${copies})`, async () => {
            const { edit, setExternalHour, poll, states, writes } = simulatePeriod(copies, 2);
            await edit('speed', 3);
            await edit('speed', 1);
            setExternalHour(9);
            if (observation === 'poll') {
                expect(await poll()).to.equal(true);
            } else if (observation === 'recovery') {
                await edit('speed', 4); // Invalid input: reload the week without a write.
            }
            if (observation !== 'none') {
                expect(states.get(`${prefix}.diagnostics.lastScheduleRead`)).to.be.a('string');
                expect(states.get(`${prefix}.schedule.monday.p1.endHour`)).to.equal(9);
            }

            await edit('speed', 2);
            expect(writes).to.have.lengthOf(2);
            expect(states.get(`${prefix}.schedule.monday.p1.speed`)).to.equal(1);
            expect(states.get(`${prefix}.schedule.monday.p1.endHour`)).to.equal(9);
            expect(states.get(`${prefix}.diagnostics.lastError`)).to.contain(
                copies === 2 ? 'Conflicting schedule responses' : 'Unexpected or duplicate schedule period',
            );
            await edit('speed', 2);
            expect(writes).to.have.lengthOf(3);
            expect(writes.at(-1)).to.deep.equal(Buffer.from([1, 1, 2, 0xab, 15, 9]));
        });
    }

    it('does not write on continuing disagreement and restores the verified week', async () => {
        const changed = Buffer.from(first[0]);
        changed[3] = 0xab;
        const { adapter, states, scheduleIds } = setup(
            response(first[0]),
            response(changed, first[2]),
            response(first[0], first[2], first[3]),
            response(...first),
            response(...second),
        );

        await adapter.onStateChange(`${stateId}.endHour`, { val: 9, ack: false });

        expect(writePacket.mock.callCount()).to.equal(0);
        expect(scheduleIds()).to.have.lengthOf(84);
        expect(states.get(`${prefix}.schedule.monday.p1.endHour`)).to.equal(8);
        expect(states.get(`${prefix}.diagnostics.lastError`)).to.contain('Conflicting schedule responses');
    });
});

describe('SIKU main lifecycle orchestration', () => {
    it('applies a busy backoff instead of scheduling an overdue RTC check at zero milliseconds', async () => {
        const adapter = createAdapter() as {
            runtimeDevices: Map<string, SikuRuntimeDeviceConfig>;
            getStateAsync: (id: string) => Promise<ioBroker.State | null>;
            setTimeout: (callback: () => void, delay: number) => ioBroker.Timeout;
            startTimeCheckScheduler: (minimumDelayMs?: number) => Promise<void>;
        };
        adapter.runtimeDevices.set('001800354353530B', createRuntimeDevice());
        adapter.getStateAsync = () => Promise.resolve(null);
        let scheduledDelay: number | undefined;
        adapter.setTimeout = (_callback, delay) => {
            scheduledDelay = delay;
            return 1 as unknown as ioBroker.Timeout;
        };

        await adapter.startTimeCheckScheduler(60_000);

        expect(scheduledDelay).to.equal(60_000);
    });

    it('reschedules a skipped concurrent time check with the one-minute backoff', async () => {
        const adapter = createAdapter() as {
            runTimeChecks: () => Promise<{ skippedBecauseBusy: boolean; failed: number }>;
            startTimeCheckScheduler: (minimumDelayMs?: number) => Promise<void>;
            executeScheduledTimeCheck: () => Promise<void>;
        };
        adapter.runTimeChecks = () => Promise.resolve({ skippedBecauseBusy: true, failed: 0 });
        let observedMinimumDelay: number | undefined;
        adapter.startTimeCheckScheduler = minimumDelayMs => {
            observedMinimumDelay = minimumDelayMs;
            return Promise.resolve();
        };

        await adapter.executeScheduledTimeCheck();

        expect(observedMinimumDelay).to.equal(60_000);
    });

    it('reschedules a failed time check with the one-minute backoff', async () => {
        const adapter = createAdapter() as {
            runTimeChecks: () => Promise<{ skippedBecauseBusy: boolean; failed: number }>;
            startTimeCheckScheduler: (minimumDelayMs?: number) => Promise<void>;
            executeScheduledTimeCheck: () => Promise<void>;
        };
        adapter.runTimeChecks = () => Promise.resolve({ skippedBecauseBusy: false, failed: 1 });
        let observedMinimumDelay: number | undefined;
        adapter.startTimeCheckScheduler = minimumDelayMs => {
            observedMinimumDelay = minimumDelayMs;
            return Promise.resolve();
        };

        await adapter.executeScheduledTimeCheck();

        expect(observedMinimumDelay).to.equal(60_000);
    });

    it('removes only stale configured-device object roots', async () => {
        const adapter = createAdapter({
            config: {
                devices: [
                    {
                        id: '001800354353530B',
                        host: '192.168.55.46',
                        name: 'Current',
                        enabled: true,
                        discoveredType: '',
                        lastSeen: '',
                    },
                ],
            },
        }) as {
            getAdapterObjectsAsync: () => Promise<Record<string, ioBroker.Object>>;
            delObjectAsync: (id: string, options: { recursive: boolean }) => Promise<void>;
            cleanupOrphanedDeviceObjects: () => Promise<void>;
        };
        adapter.getAdapterObjectsAsync = () =>
            Promise.resolve({
                'siku.0.devices.001800354353530B': { type: 'device' } as ioBroker.DeviceObject,
                'siku.0.devices.004500324353530B': { type: 'device' } as ioBroker.DeviceObject,
            });
        const deleted: string[] = [];
        adapter.delObjectAsync = id => {
            deleted.push(id);
            return Promise.resolve();
        };

        await adapter.cleanupOrphanedDeviceObjects();

        expect(deleted).to.deep.equal(['devices.004500324353530B']);
    });

    it('preserves stale device trees with custom bindings and all trees for an empty config', async () => {
        const staleRoot = 'siku.0.devices.004500324353530B';
        const adapter = createAdapter({
            config: {
                devices: [
                    {
                        id: '001800354353530B',
                        host: '192.168.55.46',
                        name: 'Current',
                        enabled: true,
                        discoveredType: '',
                        lastSeen: '',
                    },
                ],
            },
        }) as {
            config: ioBroker.AdapterConfig;
            getAdapterObjectsAsync: () => Promise<Record<string, ioBroker.Object>>;
            delObjectAsync: (id: string, options: { recursive: boolean }) => Promise<void>;
            cleanupOrphanedDeviceObjects: () => Promise<void>;
        };
        adapter.getAdapterObjectsAsync = () =>
            Promise.resolve({
                [staleRoot]: { type: 'device', common: { name: 'Old fan' }, native: {} },
                [`${staleRoot}.info.connection`]: {
                    type: 'state',
                    common: {
                        name: 'Connection',
                        type: 'boolean',
                        role: 'indicator.connected',
                        read: true,
                        write: false,
                        custom: { 'system.adapter.history.0': { enabled: true } },
                    },
                    native: {},
                },
            } as unknown as Record<string, ioBroker.Object>);
        const deleted: string[] = [];
        adapter.delObjectAsync = id => {
            deleted.push(id);
            return Promise.resolve();
        };

        await adapter.cleanupOrphanedDeviceObjects();
        adapter.config.devices = [];
        await adapter.cleanupOrphanedDeviceObjects();

        expect(deleted).to.deep.equal([]);
    });

    it('treats stale-object cleanup as best-effort startup maintenance', async () => {
        const adapter = createAdapter() as {
            log: { warn: (message: string) => void };
            extendObjectAsync: () => Promise<void>;
            cleanupOrphanedDeviceObjects: () => Promise<void>;
            initializeRuntimeDevices: () => Promise<void>;
        };
        adapter.extendObjectAsync = () => Promise.resolve();
        adapter.cleanupOrphanedDeviceObjects = () => Promise.reject(new Error('object is locked'));
        let warning = '';
        adapter.log.warn = message => {
            warning = message;
        };

        await adapter.initializeRuntimeDevices();

        expect(warning).to.equal('Stale device object cleanup failed: object is locked');
    });

    it('does not mutate runtime config for discovery calls outside the Admin UI', async () => {
        const adapter = createAdapter() as {
            enqueueNetworkOperation: <T>(operation: (signal: AbortSignal) => Promise<T>) => Promise<T>;
            applyDiscoveryResults: (devices: unknown[]) => Promise<void>;
            sendMessageResponse: (obj: ioBroker.Message, response: Record<string, unknown>) => void;
            handleDiscoverMessage: (obj: ioBroker.Message) => Promise<void>;
        };
        adapter.enqueueNetworkOperation = () =>
            Promise.resolve([
                {
                    host: '192.168.55.46',
                    port: 4000,
                    deviceId: '001800354353530B',
                    deviceTypeCode: 14,
                    deviceTypeHex: '0E00',
                    receivedAt: '2026-07-26T00:00:00.000Z',
                },
            ]) as Promise<never>;
        let runtimeMutationCalled = false;
        adapter.applyDiscoveryResults = () => {
            runtimeMutationCalled = true;
            return Promise.resolve();
        };
        let response: Record<string, unknown> | undefined;
        adapter.sendMessageResponse = (_obj, messageResponse) => {
            response = messageResponse;
        };

        await adapter.handleDiscoverMessage({
            command: 'discover',
            message: {},
            from: 'system.adapter.javascript.0',
        } as ioBroker.Message);

        expect(runtimeMutationCalled).to.equal(false);
        expect(response?.result).to.equal('discoveryFoundNotSaved');
        expect(response).not.to.have.property('native');
        expect(response).not.to.have.property('saveConfig');
    });

    it('aborts outstanding operations before completing unload', () => {
        const adapter = createAdapter() as {
            shutdownController: AbortController;
            unloading: boolean;
            onUnload: (callback: () => void) => void;
        };
        let callbackCalled = false;

        adapter.onUnload(() => {
            callbackCalled = true;
        });

        expect(adapter.unloading).to.equal(true);
        expect(adapter.shutdownController.signal.aborted).to.equal(true);
        expect(callbackCalled).to.equal(true);
    });

    it('limits diagnostic error values to the configured state-safe size', () => {
        const adapter = createAdapter() as {
            limitDiagnosticError: (message: string) => string;
        };

        expect(adapter.limitDiagnosticError('x'.repeat(2_000))).to.have.length(1_024);
    });

    it('terminates for an immediate restart after a contained startup failure', async () => {
        const adapter = createAdapter() as {
            log: { error: (message: string) => void };
            setState: () => Promise<void>;
            terminate: (reason?: string, exitCode?: number) => never;
            onReady: () => Promise<void>;
        };
        adapter.setState = () => Promise.reject(new Error('states database unavailable'));
        let loggedError = '';
        let termination: { reason?: string; exitCode?: number } | undefined;
        adapter.log.error = message => {
            loggedError = message;
        };
        adapter.terminate = (reason, exitCode) => {
            termination = { reason, exitCode };
            return undefined as never;
        };

        await adapter.onReady();

        expect(loggedError).to.equal('Adapter startup failed: states database unavailable');
        expect(termination).to.deep.equal({
            reason: 'Adapter startup failed: states database unavailable',
            exitCode: 12,
        });
    });
});
