import { fail, rejects } from 'node:assert/strict';
import { expect } from 'chai';
import { SikuFunction } from './siku-constants';
import { buildPacket, buildWritePayload, parsePacket, type SikuWriteRequestEntry } from './siku-protocol';
import {
    buildScheduleReadRequests,
    buildScheduleReadRequestChunks,
    decodeScheduleUpdates,
    getScheduleStateDefinition,
    isScheduleStateId,
    readCompleteSchedulePackets,
    shouldRefreshSchedule,
    SikuScheduleWriter,
} from './siku-schedule';

describe('SIKU schedule helpers', () => {
    const deviceId = '001800354353530B';

    function echo(request: SikuWriteRequestEntry): Promise<ReturnType<typeof parsePacket>> {
        return Promise.resolve(
            parsePacket(buildPacket(deviceId, '1111', SikuFunction.Response, buildWritePayload([request]))),
        );
    }

    function scheduleResponse(
        parameters: ReturnType<typeof buildScheduleReadRequests>,
    ): ReturnType<typeof parsePacket> {
        const payload = buildWritePayload(
            parameters.map(({ parameter, requestValue }) => ({
                parameter,
                value: Buffer.from([...requestValue, 3, 0, 59, 23]),
            })),
        );
        return parsePacket(buildPacket(deviceId, '1111', SikuFunction.Response, payload));
    }

    it('builds one extended read request per weekday and period', () => {
        const requests = buildScheduleReadRequests();

        expect(requests).to.have.lengthOf(28);
        expect(requests[0]).to.deep.equal({
            parameter: 0x0077,
            valueSize: 2,
            requestValue: Buffer.from([0x01, 0x01]),
        });
        expect(requests[27]).to.deep.equal({
            parameter: 0x0077,
            valueSize: 2,
            requestValue: Buffer.from([0x07, 0x04]),
        });
    });

    it('splits schedule reads into two response-size-safe weekday chunks', () => {
        const chunks = buildScheduleReadRequestChunks();

        expect(chunks).to.have.lengthOf(2);
        expect(chunks.flat()).to.deep.equal(buildScheduleReadRequests());
        expect(chunks[0]).to.have.lengthOf(16);
        expect(chunks[1]).to.have.lengthOf(12);
        expect(chunks[0].every(entry => entry.requestValue[0] <= 4)).to.equal(true);
        expect(chunks[1].every(entry => entry.requestValue[0] >= 5)).to.equal(true);
    });

    it('returns all 84 distinct schedule states only after both chunks were verified', async () => {
        const calls: number[] = [];
        const packets = await readCompleteSchedulePackets(parameters => {
            calls.push(parameters.length);
            return Promise.resolve(scheduleResponse(parameters));
        });

        expect(calls).to.deep.equal([16, 12]);
        const updates = packets.flatMap(decodeScheduleUpdates);
        expect(updates).to.have.lengthOf(84);
        expect(new Set(updates.map(update => update.relativeId)).size).to.equal(84);
    });

    it('rejects the complete schedule read instead of exposing partial packets', async () => {
        const calls: number[] = [];
        await rejects(
            readCompleteSchedulePackets(parameters => {
                calls.push(parameters.length);
                if (calls.length === 2) {
                    return Promise.reject(new Error('second chunk failed'));
                }
                return Promise.resolve(scheduleResponse(parameters));
            }),
            /second chunk failed/,
        );

        expect(calls).to.deep.equal([16, 12]);
    });

    for (const [reason, bytes] of [
        ['duplicate period replacing another entry', [5, 2, 1, 0, 30, 8]],
        ['period from another chunk', [4, 1, 1, 0, 30, 8]],
        ['write-only weekday', [8, 1, 1, 0, 30, 8]],
        ['invalid period', [5, 0, 1, 0, 30, 8]],
        ['invalid speed', [5, 1, 4, 0, 30, 8]],
        ['invalid minute', [5, 1, 1, 0, 60, 8]],
        ['invalid hour', [5, 1, 1, 0, 30, 24]],
        ['truncated period', [5, 1, 1, 0, 30]],
    ] as const) {
        it(`rejects the entire week: ${reason}`, async () => {
            const read = readCompleteSchedulePackets(parameters => {
                const packet = scheduleResponse(parameters);
                if (parameters[0].requestValue[0] === 5) {
                    packet.entries[0].value = Buffer.from(bytes);
                }
                return Promise.resolve(packet);
            });
            await rejects(read, /schedule/i);
        });
    }

    it('rejects missing, additional and unsupported entries, including a non-response function', async () => {
        for (const problem of ['missing', 'extra', 'unsupported', 'wrong function']) {
            const read = readCompleteSchedulePackets(parameters => {
                const packet = scheduleResponse(parameters);
                const first = packet.entries[0];
                if (problem === 'missing') {
                    packet.entries.pop();
                } else if (problem === 'extra') {
                    packet.entries.push(first);
                } else if (problem === 'unsupported') {
                    first.unsupported = true;
                } else {
                    first.functionCode = SikuFunction.Read;
                }
                return Promise.resolve(packet);
            });
            await rejects(read, /schedule/i);
        }
    });

    it('refreshes schedules on startup, after 15 minutes, after a failed read or after clock rollback', () => {
        const now = 1_000_000;
        expect(shouldRefreshSchedule('startup', now - 1_000, now)).to.equal(true);
        expect(shouldRefreshSchedule('interval', undefined, now)).to.equal(true);
        expect(shouldRefreshSchedule('interval', now - 14 * 60 * 1000, now)).to.equal(false);
        expect(shouldRefreshSchedule('interval', now - 15 * 60 * 1000, now)).to.equal(true);
        expect(shouldRefreshSchedule('interval', now + 1_000, now)).to.equal(true);
    });

    it('decodes schedule entries into weekday/period states', () => {
        const packet = buildPacket(
            Buffer.from('001800354353530B', 'ascii'),
            '1111',
            SikuFunction.Response,
            Buffer.from([
                0xfe, 0x06, 0x77, 0x01, 0x01, 0x02, 0x00, 0x1e, 0x06, 0xfe, 0x06, 0x77, 0x01, 0x02, 0x03, 0x00, 0x2d,
                0x09,
            ]),
        );

        const updates = decodeScheduleUpdates(parsePacket(packet));
        const asMap = new Map(updates.map(update => [update.relativeId, update.value]));

        expect(asMap.get('schedule.monday.p1.speed')).to.equal(2);
        expect(asMap.get('schedule.monday.p1.endHour')).to.equal(6);
        expect(asMap.get('schedule.monday.p1.endMinute')).to.equal(30);
        expect(asMap.get('schedule.monday.p2.speed')).to.equal(3);
        expect(asMap.get('schedule.monday.p2.endHour')).to.equal(9);
        expect(asMap.get('schedule.monday.p2.endMinute')).to.equal(45);
    });

    it('changes only the selected byte of a fresh period, preserving zero values and the reserved byte', async () => {
        const current = scheduleResponse([buildScheduleReadRequests()[27]]);
        current.entries[0].value = Buffer.from([7, 4, 0, 0xab, 15, 0]);
        const updates = await new SikuScheduleWriter().writeField(
            deviceId,
            'schedule.sunday.p4.endMinute',
            0,
            parameters => {
                const packet = scheduleResponse(parameters);
                packet.entries[0] = current.entries[0];
                packet.entries.reverse();
                return Promise.resolve(packet);
            },
            request => {
                expect(request).to.deep.equal({ parameter: 0x0077, value: Buffer.from([7, 4, 0, 0xab, 0, 0]) });
                return echo(request);
            },
        );
        expect(current.entries[0].value[4]).to.equal(15);
        expect(updates.map(update => update.value)).to.deep.equal([0, 0, 0]);
    });

    it('does not accept an old single-period reply or a timeout as an independent confirmation', async () => {
        for (const failure of ['duplicate', 'timeout']) {
            let reads = 0;
            await rejects(
                new SikuScheduleWriter().writeField(
                    deviceId,
                    'schedule.monday.p1.speed',
                    2,
                    parameters => {
                        if (++reads === 2 && failure === 'timeout') {
                            return Promise.reject(new Error('timeout'));
                        }
                        return Promise.resolve(scheduleResponse(parameters.slice(0, 1)));
                    },
                    () => fail('unexpected write'),
                ),
                failure === 'timeout' ? /timeout/ : /Incomplete schedule response/,
            );
            expect(reads).to.equal(2);
        }
    });

    it('isolates confirmations by device, weekday and period and retains them after a failed cross-check', async () => {
        const writer = new SikuScheduleWriter();
        const state = 'schedule.monday.p1.speed';
        const read = (
            parameters: ReturnType<typeof buildScheduleReadRequests>,
        ): Promise<ReturnType<typeof parsePacket>> => Promise.resolve(scheduleResponse(parameters));
        await writer.writeField(deviceId, state, 2, read, echo);
        await writer.writeField('AAAAAAAAAAAAAAAA', state, 1, read, echo);
        await writer.writeField(deviceId, 'schedule.tuesday.p1.speed', 1, read, echo);
        await writer.writeField(deviceId, 'schedule.monday.p2.speed', 1, read, echo);

        const unexpected = (): never => fail('unexpected write');
        for (const [invalid, diagnostic] of [
            ['timeout', /timeout/],
            ['missing', /Incomplete schedule response/],
            ['disagreement', /Conflicting schedule responses/],
        ] as const) {
            await rejects(
                writer.writeField(
                    deviceId,
                    state,
                    1,
                    parameters => {
                        const packet = scheduleResponse(parameters);
                        if (parameters.length === 10) {
                            if (invalid === 'timeout') {
                                return Promise.reject(new Error('timeout'));
                            }
                            if (invalid === 'missing') {
                                packet.entries.pop();
                            } else {
                                packet.entries[0].value[2] = 2;
                            }
                        }
                        return Promise.resolve(packet);
                    },
                    unexpected,
                ),
                diagnostic,
            );
        }
        await rejects(writer.writeField(deviceId, state, 1, read, unexpected), /last confirmed/);
        await writer.writeField(deviceId, state, 1, read, echo);
    });

    it('changes the confirmation set even after timeout or when editing another period of the same day', async () => {
        const writer = new SikuScheduleWriter();
        const signatures = new Set<string>();
        const read = (
            parameters: ReturnType<typeof buildScheduleReadRequests>,
        ): Promise<ReturnType<typeof parsePacket>> => {
            if (parameters.length === 10) {
                const selectors = parameters.map(p => p.requestValue.toString('hex')).sort();
                expect(new Set(selectors).size).to.equal(10);
                const days = parameters.map(p => p.requestValue[0]).sort((a, b) => a - b);
                expect(days).to.deep.equal([1, 2, 3, 4, 4, 4, 4, 5, 6, 7]);
                signatures.add(selectors.join());
                if (signatures.size === 1) {
                    return Promise.reject(new Error('confirmation timeout'));
                }
            }
            return Promise.resolve(scheduleResponse(parameters.slice().reverse()));
        };
        const state = 'schedule.thursday.p4.speed';
        await rejects(writer.writeField(deviceId, state, 2, read, echo), /confirmation timeout/);
        await writer.writeField(deviceId, state, 2, read, echo);
        await writer.writeField(deviceId, 'schedule.thursday.p1.speed', 1, read, echo);
        expect(signatures.size).to.equal(3);
    });

    it('does not replace a confirmed write with the first chunk of a failed week', async () => {
        const writer = new SikuScheduleWriter();
        const state = 'schedule.monday.p1.speed';
        const read = (
            parameters: ReturnType<typeof buildScheduleReadRequests>,
        ): Promise<ReturnType<typeof parsePacket>> => Promise.resolve(scheduleResponse(parameters));
        await writer.writeField(deviceId, state, 2, read, echo);
        await rejects(
            writer.readWeek(deviceId, parameters =>
                parameters[0].requestValue[0] === 1
                    ? read(parameters)
                    : Promise.reject(new Error('second chunk failed')),
            ),
            /second chunk failed/,
        );
        // All three reads say 3, but the incomplete week must not have replaced the echo of 2.
        await rejects(
            writer.writeField(deviceId, state, 1, read, () => fail('unexpected write')),
            /last confirmed/,
        );
    });

    it('requires an independent day after an invalid echo, even if a previous day check failed', async () => {
        const writer = new SikuScheduleWriter();
        const state = 'schedule.monday.p1.speed';
        await rejects(
            writer.writeField(
                deviceId,
                state,
                2,
                parameters => Promise.resolve(scheduleResponse(parameters)),
                request => echo({ parameter: request.parameter, value: [1, 1, 1, 0, 59, 23] }),
            ),
            /echo mismatch/,
        );
        const reads: number[] = [];
        let dropDay = true;
        const read = (
            parameters: ReturnType<typeof buildScheduleReadRequests>,
        ): Promise<ReturnType<typeof parsePacket>> => {
            reads.push(parameters.length);
            if (dropDay && parameters.length === 10) {
                return Promise.reject(new Error('day timeout'));
            }
            return Promise.resolve(scheduleResponse(parameters));
        };
        await rejects(
            writer.writeField(deviceId, state, 2, read, () => fail('unexpected write')),
            /day timeout/,
        );
        dropDay = false;
        await writer.writeField(deviceId, state, 3, read, echo);
        await writer.writeField(deviceId, state, 2, read, echo);
        expect(reads).to.deep.equal([1, 2, 10, 1, 2, 10, 1, 2, 10]);
    });

    it('exposes schedule state metadata for subscriptions and period selection', () => {
        expect(isScheduleStateId('schedule.sunday.p4.endHour')).to.equal(true);
        expect(isScheduleStateId('control.power')).to.equal(false);
        expect(getScheduleStateDefinition('schedule.sunday.p4.endHour')).to.include({
            dayKey: 'sunday',
            dayNumber: 7,
            periodNumber: 4,
            field: 'endHour',
        });
        expect(getScheduleStateDefinition('schedule.sunday.p4.endHour')?.common).to.include({
            role: 'level',
            write: true,
        });
        expect(getScheduleStateDefinition('schedule.sunday.p4.endMinute')?.common).to.include({
            role: 'level',
            write: true,
        });
    });

    it('rejects invalid changes before reading or writing a period', async () => {
        const writer = new SikuScheduleWriter();
        const unexpected = (): never => fail('unexpected device operation');
        for (const [field, value] of [
            ['speed', 4],
            ['speed', -1],
            ['endHour', 24],
            ['endMinute', 60],
            ['endMinute', 1.5],
            ['endHour', null],
        ] as const) {
            await rejects(
                writer.writeField(deviceId, `schedule.tuesday.p1.${field}`, value, unexpected, unexpected),
                /must be an integer/,
            );
        }
    });

    it('never sends a write after a timeout, invalid sibling or ambiguous period response', async () => {
        const writer = new SikuScheduleWriter();
        const state = 'schedule.monday.p1.speed';
        const unexpected = (): never => fail('unexpected write');
        const invalid = scheduleResponse([buildScheduleReadRequests()[0]]);
        invalid.entries[0].value[5] = 24;
        const ambiguous = scheduleResponse(buildScheduleReadRequests().slice(0, 2));
        await rejects(
            writer.writeField(deviceId, state, 2, () => Promise.reject(new Error('timeout')), unexpected),
            /timeout/,
        );
        await rejects(
            writer.writeField(deviceId, state, 2, () => Promise.resolve(invalid), unexpected),
            /Schedule end hour/,
        );
        await rejects(
            writer.writeField(deviceId, state, 2, () => Promise.resolve(ambiguous), unexpected),
            /Unexpected/,
        );
    });
});
