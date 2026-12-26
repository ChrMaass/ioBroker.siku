import { randomInt } from 'node:crypto';
import { SIKU_PARAMETER_SCHEDULE, SIKU_SCHEDULE_REFRESH_INTERVAL_MS, SikuFunction } from './siku-constants';
import type { SikuRelativeStateUpdate } from './siku-state-mapping';
import type { ParsedSikuPacket, SikuPacketEntry, SikuReadRequestEntry, SikuWriteRequestEntry } from './siku-protocol';

export type SikuScheduleDayKey = 'monday' | 'tuesday' | 'wednesday' | 'thursday' | 'friday' | 'saturday' | 'sunday';

export type SikuScheduleField = 'speed' | 'endHour' | 'endMinute';

interface SikuScheduleDayDefinition {
    key: SikuScheduleDayKey;
    number: number;
    name: string;
}

export interface SikuScheduleStateDefinition {
    relativeId: string;
    dayKey: SikuScheduleDayKey;
    dayNumber: number;
    periodNumber: number;
    field: SikuScheduleField;
    common: Partial<ioBroker.StateCommon>;
}

interface ScheduleReadRequest extends SikuReadRequestEntry {
    requestValue: Buffer;
}

type ReadSchedule = (parameters: ScheduleReadRequest[]) => Promise<ParsedSikuPacket>;

const SCHEDULE_FIELDS = {
    speed: { offset: 2, max: 3, name: 'Schedule speed' },
    endHour: { offset: 5, max: 23, name: 'Schedule end hour' },
    endMinute: { offset: 4, max: 59, name: 'Schedule end minute' },
} as const;

const SIKU_SCHEDULE_DAYS: readonly SikuScheduleDayDefinition[] = [
    { key: 'monday', number: 1, name: 'Monday' },
    { key: 'tuesday', number: 2, name: 'Tuesday' },
    { key: 'wednesday', number: 3, name: 'Wednesday' },
    { key: 'thursday', number: 4, name: 'Thursday' },
    { key: 'friday', number: 5, name: 'Friday' },
    { key: 'saturday', number: 6, name: 'Saturday' },
    { key: 'sunday', number: 7, name: 'Sunday' },
] as const;

const SIKU_SCHEDULE_PERIODS = [1, 2, 3, 4] as const;
// One of four periods on each of the six other days distinguishes 4^6 requests.
const CONFIRMATION_VARIANTS = SIKU_SCHEDULE_PERIODS.length ** (SIKU_SCHEDULE_DAYS.length - 1);

function buildScheduleStateDefinitions(): SikuScheduleStateDefinition[] {
    const definitions: SikuScheduleStateDefinition[] = [];

    for (const day of SIKU_SCHEDULE_DAYS) {
        for (const periodNumber of SIKU_SCHEDULE_PERIODS) {
            const baseRelativeId = `schedule.${day.key}.p${periodNumber}`;

            definitions.push(
                {
                    relativeId: `${baseRelativeId}.speed`,
                    dayKey: day.key,
                    dayNumber: day.number,
                    periodNumber,
                    field: 'speed',
                    common: {
                        name: `${day.name} Period ${periodNumber} - Fan speed`,
                        role: 'level.speed',
                        type: 'number',
                        read: true,
                        write: true,
                        min: 0,
                        max: SCHEDULE_FIELDS.speed.max,
                        def: 0,
                    },
                },
                {
                    relativeId: `${baseRelativeId}.endHour`,
                    dayKey: day.key,
                    dayNumber: day.number,
                    periodNumber,
                    field: 'endHour',
                    common: {
                        name: `${day.name} Period ${periodNumber} - End hour`,
                        role: 'level',
                        type: 'number',
                        read: true,
                        write: true,
                        min: 0,
                        max: SCHEDULE_FIELDS.endHour.max,
                        def: 0,
                    },
                },
                {
                    relativeId: `${baseRelativeId}.endMinute`,
                    dayKey: day.key,
                    dayNumber: day.number,
                    periodNumber,
                    field: 'endMinute',
                    common: {
                        name: `${day.name} Period ${periodNumber} - End minute`,
                        role: 'level',
                        type: 'number',
                        read: true,
                        write: true,
                        min: 0,
                        max: SCHEDULE_FIELDS.endMinute.max,
                        def: 0,
                    },
                },
            );
        }
    }

    return definitions;
}

const SIKU_SCHEDULE_STATE_DEFINITIONS_INTERNAL = buildScheduleStateDefinitions();
const SIKU_SCHEDULE_STATE_DEFINITION_MAP = new Map(
    SIKU_SCHEDULE_STATE_DEFINITIONS_INTERNAL.map(definition => [definition.relativeId, definition]),
);

function getScheduleDayByNumber(dayNumber: number): SikuScheduleDayDefinition | undefined {
    return SIKU_SCHEDULE_DAYS.find(day => day.number === dayNumber);
}

function validateScheduleInteger(value: ioBroker.StateValue, field: SikuScheduleField): number {
    const { max, name } = SCHEDULE_FIELDS[field];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > max) {
        throw new Error(`${name} must be an integer between 0 and ${max}`);
    }

    return value;
}

export const SIKU_SCHEDULE_STATE_DEFINITIONS = SIKU_SCHEDULE_STATE_DEFINITIONS_INTERNAL;
export const SIKU_SCHEDULE_WRITABLE_STATE_IDS = SIKU_SCHEDULE_STATE_DEFINITIONS_INTERNAL.map(
    definition => definition.relativeId,
);

export function getScheduleStateDefinition(relativeId: string): SikuScheduleStateDefinition | undefined {
    return SIKU_SCHEDULE_STATE_DEFINITION_MAP.get(relativeId);
}

export function getScheduleStateDefinitions(): SikuScheduleStateDefinition[] {
    return [...SIKU_SCHEDULE_STATE_DEFINITIONS_INTERNAL];
}

export function getScheduleDayDefinitions(): Array<{ key: SikuScheduleDayKey; name: string }> {
    return SIKU_SCHEDULE_DAYS.map(day => ({ key: day.key, name: day.name }));
}

export function isScheduleStateId(relativeId: string): boolean {
    return SIKU_SCHEDULE_STATE_DEFINITION_MAP.has(relativeId);
}

function periodRequest(dayNumber: number, periodNumber: number): ScheduleReadRequest {
    return {
        parameter: SIKU_PARAMETER_SCHEDULE,
        valueSize: 2,
        requestValue: Buffer.from([dayNumber, periodNumber]),
    };
}

export function buildScheduleReadRequests(): ScheduleReadRequest[] {
    return SIKU_SCHEDULE_DAYS.flatMap(day =>
        SIKU_SCHEDULE_PERIODS.map(periodNumber => periodRequest(day.number, periodNumber)),
    );
}

/**
 * Splits the weekly schedule into two weekday-aligned reads.
 *
 * A response for all 28 periods is 280 bytes on current devices, while the protocol PDF documents
 * a 256-byte maximum packet size. Two chunks retain broad device compatibility without issuing one
 * UDP request per weekday.
 */
export function buildScheduleReadRequestChunks(): ScheduleReadRequest[][] {
    const requests = buildScheduleReadRequests();
    return [requests.filter(entry => entry.requestValue[0] <= 4), requests.filter(entry => entry.requestValue[0] >= 5)];
}

function validateScheduleEntry(entry: SikuPacketEntry): void {
    if (
        entry.parameter !== SIKU_PARAMETER_SCHEDULE ||
        entry.unsupported ||
        entry.functionCode !== SikuFunction.Response ||
        entry.value.length !== 6
    ) {
        throw new Error('Invalid or unsupported schedule response');
    }

    validateScheduleInteger(entry.value[SCHEDULE_FIELDS.speed.offset], 'speed');
    validateScheduleInteger(entry.value[SCHEDULE_FIELDS.endHour.offset], 'endHour');
    validateScheduleInteger(entry.value[SCHEDULE_FIELDS.endMinute.offset], 'endMinute');
}

/**
 * The parameter number is identical for every period. Match each selector exactly once,
 * in any order, before accepting a weekly chunk or a single-period read/write response.
 *
 * @param packet Device response for this request
 * @param requests Day/period selectors sent to the device
 */
function validateScheduleResponse(packet: ParsedSikuPacket, requests: readonly ScheduleReadRequest[]): void {
    const missing = new Set(requests.map(request => request.requestValue.toString('hex')));
    for (const entry of packet.entries) {
        validateScheduleEntry(entry);
        const { value } = entry;
        if (!missing.delete(value.toString('hex', 0, 2))) {
            throw new Error(`Unexpected or duplicate schedule period ${value[0]}/${value[1]}`);
        }
    }
    if (missing.size) {
        throw new Error(`Incomplete schedule response: ${missing.size} missing period(s)`);
    }
}

/**
 * Keep both chunks local until every requested period has been verified.
 *
 * @param readChunk Reads one response-size-safe schedule chunk.
 */
export async function readCompleteSchedulePackets(readChunk: ReadSchedule): Promise<ParsedSikuPacket[]> {
    const packets: ParsedSikuPacket[] = [];
    for (const parameters of buildScheduleReadRequestChunks()) {
        const packet = await readChunk(parameters);
        validateScheduleResponse(packet, parameters);
        packets.push(packet);
    }
    return packets;
}

export function shouldRefreshSchedule(
    trigger: 'startup' | 'interval',
    lastSuccessfulRefreshMs: number | undefined,
    nowMs: number,
): boolean {
    return (
        trigger === 'startup' ||
        lastSuccessfulRefreshMs === undefined ||
        nowMs < lastSuccessfulRefreshMs ||
        nowMs - lastSuccessfulRefreshMs >= SIKU_SCHEDULE_REFRESH_INTERVAL_MS
    );
}

export function decodeScheduleUpdates(packet: ParsedSikuPacket): SikuRelativeStateUpdate[] {
    return packet.entries.flatMap(entry => {
        validateScheduleEntry(entry);
        const { value } = entry;
        const day = getScheduleDayByNumber(value[0]);
        const periodNumber = value[1];
        if (!day || periodNumber < 1 || periodNumber > 4) {
            throw new Error(`Invalid schedule period ${value[0]}/${periodNumber}`);
        }
        const baseId = `schedule.${day.key}.p${periodNumber}`;
        return [
            { relativeId: `${baseId}.speed`, value: value[SCHEDULE_FIELDS.speed.offset] },
            { relativeId: `${baseId}.endHour`, value: value[SCHEDULE_FIELDS.endHour.offset] },
            { relativeId: `${baseId}.endMinute`, value: value[SCHEDULE_FIELDS.endMinute.offset] },
        ];
    });
}

async function readTargetPeriod(requests: ScheduleReadRequest[], read: ReadSchedule): Promise<Buffer> {
    const packet = await read(requests);
    validateScheduleResponse(packet, requests);
    // Validation guarantees one match, but the reply may be reordered.
    const target = requests[0].requestValue;
    return packet.entries.find(entry => entry.value.subarray(0, 2).equals(target))!.value;
}

// A delayed reply to a previous edit can match the same day and period. Vary the
// number of selectors so one such datagram cannot also confirm its own old value.
// The matching pair is only a candidate. It still needs an independent day read.
async function readMatchingPair(
    target: ScheduleReadRequest,
    field: SikuScheduleField,
    read: ReadSchedule,
): Promise<Buffer> {
    const [day, period] = target.requestValue;
    // Distinct companion selectors also prevent a pair of delayed replies for one
    // field (e.g. speed) from authorizing the next change to another (e.g. hour).
    const [a, b, c] = SIKU_SCHEDULE_PERIODS.filter(number => number !== period);
    const companions = { speed: [a, b], endHour: [b, c], endMinute: [c, a] }[field];
    const selectors = [target, ...companions.map(number => periodRequest(day, number))];
    let previous: Buffer | undefined;

    for (const count of [1, 2, 3]) {
        const current = await readTargetPeriod(selectors.slice(0, count), read);
        if (previous?.equals(current)) {
            return Buffer.from(current);
        }
        previous = current;
    }

    throw new Error(`Conflicting schedule responses for period ${day}/${period}; write cancelled`);
}

function periodKey(deviceId: string, value: Buffer): string {
    return `${deviceId}:${value[0]}/${value[1]}`;
}

// The device echoes selectors but has no request ID. Keep the whole target day
// and encode a rolling request number as one valid period per other weekday.
// The resulting set is independent of reply order and distinct from both week chunks.
function confirmationRequests(target: ScheduleReadRequest, sequence: number): ScheduleReadRequest[] {
    const [day, period] = target.requestValue;
    const requests = [target];
    for (const { number } of SIKU_SCHEDULE_DAYS) {
        if (number === day) {
            for (const other of SIKU_SCHEDULE_PERIODS) {
                if (other !== period) {
                    requests.push(periodRequest(day, other));
                }
            }
        } else {
            requests.push(periodRequest(number, SIKU_SCHEDULE_PERIODS[sequence % SIKU_SCHEDULE_PERIODS.length]));
            sequence = Math.floor(sequence / SIKU_SCHEDULE_PERIODS.length);
        }
    }
    return requests;
}

/** One writer per adapter. Only the device queue may access a device's periods. */
export class SikuScheduleWriter {
    // A confirmed period can veto a write, never supply bytes for one. In particular,
    // do not use ioBroker defaults (q=32), queued edits or an earlier adapter run.
    private readonly references = new Map<string, Buffer | 'unconfirmed'>();
    private readonly nextConfirmation = new Map<string, number>();

    public async readWeek(deviceId: string, read: ReadSchedule): Promise<ParsedSikuPacket[]> {
        // Update the veto only after BOTH chunks passed validation, while still
        // in the device queue. A poll and a recovery must have the same effect.
        const packets = await readCompleteSchedulePackets(read);
        for (const packet of packets) {
            for (const { value } of packet.entries) {
                this.references.set(periodKey(deviceId, value), Buffer.from(value));
            }
        }
        return packets;
    }

    private async verifyAgainstDayAndReference(
        deviceId: string,
        target: ScheduleReadRequest,
        bytes: Buffer,
        read: ReadSchedule,
    ): Promise<void> {
        // A → B → A can replay an entire set of responses. Advance before sending,
        // even on failure. Randomize the starting point to avoid a fixed restart sequence.
        const sequence = this.nextConfirmation.get(deviceId) ?? randomInt(CONFIRMATION_VARIANTS);
        this.nextConfirmation.set(deviceId, (sequence + 1) % CONFIRMATION_VARIANTS);
        const checked = await readTargetPeriod(confirmationRequests(target, sequence), read);
        const [day, period] = target.requestValue;
        const key = periodKey(deviceId, bytes);
        const last = this.references.get(key);
        if (!checked.equals(bytes)) {
            const reason = last === 'unconfirmed' ? ' after unconfirmed write' : '';
            throw new Error(`Conflicting schedule responses for period ${day}/${period}${reason}; write cancelled`);
        }

        // A conflict with a known reference always cancels this edit. Corroborate
        // a legitimate external change for the next command, never replay this one.
        if (last && last !== 'unconfirmed' && !last.equals(checked)) {
            this.references.set(key, Buffer.from(checked));
            throw new Error(`Schedule period ${day}/${period} differs from last confirmed value; write cancelled`);
        }
    }

    public async writeField(
        deviceId: string,
        relativeId: string,
        value: ioBroker.StateValue,
        readPeriod: ReadSchedule,
        writePeriod: (request: SikuWriteRequestEntry) => Promise<ParsedSikuPacket>,
    ): Promise<SikuRelativeStateUpdate[]> {
        const definition = getScheduleStateDefinition(relativeId);
        if (!definition) {
            throw new Error(`State ${relativeId} is not a schedule state`);
        }

        const { dayNumber, periodNumber, field } = definition;
        const replacement = validateScheduleInteger(value, field);
        const target = periodRequest(dayNumber, periodNumber);
        const bytes = await readMatchingPair(target, field, readPeriod);
        await this.verifyAgainstDayAndReference(deviceId, target, bytes, readPeriod);

        const key = periodKey(deviceId, bytes);
        bytes[SCHEDULE_FIELDS[field].offset] = replacement;
        // The device may apply the write even if the request times out or the
        // echo fails validation. Only an exact echo or a verified week replaces it.
        this.references.set(key, 'unconfirmed');
        const response = await writePeriod({ parameter: SIKU_PARAMETER_SCHEDULE, value: bytes });
        validateScheduleResponse(response, [target]);
        if (!response.entries[0].value.equals(bytes)) {
            throw new Error(`Schedule write echo mismatch for period ${dayNumber}/${periodNumber}`);
        }
        this.references.set(key, Buffer.from(bytes));
        return decodeScheduleUpdates(response);
    }
}
