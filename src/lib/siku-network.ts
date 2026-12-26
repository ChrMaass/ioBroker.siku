import { isAscii } from 'node:buffer';
import dgram from 'node:dgram';
import type { AddressInfo } from 'node:net';
import { networkInterfaces } from 'node:os';
import { setTimeout as nodeTimer } from 'node:timers/promises';
import {
    SIKU_DEFAULT_PASSWORD,
    SIKU_DEFAULT_PORT,
    SIKU_DISCOVERY_MAX_PASSWORDS,
    SIKU_DISCOVERY_TIMEOUT_MS,
    SIKU_PARAMETER_DEVICE_ID,
    SIKU_PARAMETER_RTC_TIME,
    SIKU_PARAMETER_RTC_CALENDAR,
    SIKU_PARAMETER_POWER,
    SIKU_TIME_CHECK_PARAMETERS,
    SIKU_PARAMETER_DEVICE_TYPE,
    SIKU_REQUEST_RETRY_DELAYS_MS,
    SIKU_REQUEST_TIMEOUT_MS,
    SikuFunction,
} from './siku-constants';
import {
    buildDiscoveryPacket,
    buildReadPacket,
    buildWritePacket,
    decodeAscii,
    decodeUnsignedLE,
    parsePacket,
    toHex,
} from './siku-protocol';
import { clockDifferenceMs, decodeRtcSnapshot, encodeRtcCalendar, encodeRtcTime } from './siku-time';
import type { ParsedSikuPacket, SikuReadRequestEntry, SikuWriteRequestEntry } from './siku-protocol';

export interface SikuDiscoveredDevice {
    host: string;
    port: number;
    deviceId: string;
    deviceTypeCode: number | null;
    deviceTypeHex: string | null;
    receivedAt: string;
}

export interface SikuDiscoveryOptions {
    broadcastAddress: string;
    password?: string;
    /** Optional credential candidates sent within the same bounded discovery window. */
    passwords?: readonly string[];
    port?: number;
    timeoutMs?: number;
    preferredBindPort?: number;
    signal?: AbortSignal;
}

export interface SikuReadDeviceOptions {
    host: string;
    deviceId: string;
    password: string;
    parameters: SikuReadRequestEntry[];
    port?: number;
    localPort?: number;
    timeoutMs?: number;
    retryDelaysMs?: readonly number[];
    signal?: AbortSignal;
}

export interface SikuWriteDeviceOptions {
    host: string;
    deviceId: string;
    password: string;
    parameters: SikuWriteRequestEntry[];
    port?: number;
    localPort?: number;
    timeoutMs?: number;
    retryDelaysMs?: readonly number[];
    signal?: AbortSignal;
}

interface SikuDiscoverySocket {
    on(event: 'error', listener: (error: Error) => void): this;
    on(event: 'message', listener: (message: Buffer, remoteInfo: dgram.RemoteInfo) => void): this;
    send(buffer: Buffer, port: number, address: string, callback: (error: Error | null) => void): void;
    setBroadcast(flag: boolean): void;
    removeAllListeners(): this;
    close(): void;
    address(): AddressInfo;
}

interface SikuRequestSocket {
    on(event: 'error', listener: (error: Error) => void): this;
    on(event: 'message', listener: (message: Buffer, remoteInfo: dgram.RemoteInfo) => void): this;
    send(buffer: Buffer, port: number, address: string, callback: (error: Error | null) => void): void;
    removeAllListeners(): this;
    close(): void;
}

function closeSocketSafely(socket: SikuDiscoverySocket | SikuRequestSocket): void {
    socket.removeAllListeners();
    // A datagram send can report a late error while close is already in progress.
    // Keep a final guard so a handled timeout or abort cannot crash the process.
    socket.on('error', () => undefined);
    socket.close();
}

export interface SikuNetworkDependencies {
    bindSocketWithFallback?: (preferredPort: number) => Promise<SikuDiscoverySocket>;
    bindRequestSocket?: (localPort: number) => Promise<SikuRequestSocket>;
    requestOnce?: (
        host: string,
        port: number,
        payload: Buffer,
        timeoutMs: number,
        localPort: number,
        signal?: AbortSignal,
    ) => Promise<Buffer>;
    sendOnce?: (host: string, port: number, payload: Buffer, localPort: number, signal?: AbortSignal) => Promise<void>;
    timer?: (timeoutMs: number) => Promise<unknown>;
    getLocalIPv4Addresses?: () => Set<string>;
    now?: () => Date;
}

function createAbortError(): Error {
    const error = new Error('SIKU network operation aborted');
    error.name = 'AbortError';
    return error;
}

function throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) {
        throw createAbortError();
    }
}

function isAbortError(error: unknown): boolean {
    return error instanceof Error && error.name === 'AbortError';
}

async function waitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) {
        return promise;
    }
    const abortSignal = signal;
    throwIfAborted(abortSignal);

    return new Promise<T>((resolve, reject) => {
        function cleanup(): void {
            abortSignal.removeEventListener('abort', onAbort);
        }
        function onAbort(): void {
            cleanup();
            reject(createAbortError());
        }

        abortSignal.addEventListener('abort', onAbort, { once: true });
        promise.then(
            value => {
                cleanup();
                resolve(value);
            },
            error => {
                cleanup();
                reject(error instanceof Error ? error : new Error(String(error)));
            },
        );
    });
}

async function waitForDelay(
    timeoutMs: number,
    injectedTimer: SikuNetworkDependencies['timer'],
    signal?: AbortSignal,
): Promise<void> {
    if (injectedTimer) {
        await waitWithSignal(Promise.resolve(injectedTimer(timeoutMs)), signal);
        return;
    }

    try {
        await nodeTimer(timeoutMs, undefined, signal ? { signal } : undefined);
    } catch (error) {
        if (isAbortError(error)) {
            throw createAbortError();
        }
        throw error;
    }
}

function getLocalIPv4Addresses(): Set<string> {
    const interfaces = networkInterfaces();
    const localAddresses = new Set<string>();

    for (const interfaceEntries of Object.values(interfaces)) {
        for (const entry of interfaceEntries ?? []) {
            if (entry.family === 'IPv4') {
                localAddresses.add(entry.address);
            }
        }
    }

    return localAddresses;
}

async function bindSocketWithFallback(preferredPort: number): Promise<dgram.Socket> {
    const portsToTry = preferredPort === 0 ? [0] : [preferredPort, 0];

    for (const port of portsToTry) {
        const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
        try {
            await new Promise<void>((resolve, reject) => {
                function onListening(): void {
                    socket.off('error', onError);
                    resolve();
                }
                function onError(error: Error): void {
                    socket.off('listening', onListening);
                    reject(error);
                }

                socket.once('error', onError);
                socket.once('listening', onListening);
                socket.bind(port);
            });
            return socket;
        } catch {
            socket.close();
            if (port === 0) {
                throw new Error('Unable to bind UDP socket for discovery');
            }
        }
    }

    throw new Error('Unable to bind UDP socket for discovery');
}

async function bindRequestSocket(localPort: number): Promise<dgram.Socket> {
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });

    await new Promise<void>((resolve, reject) => {
        function onListening(): void {
            socket.off('error', onError);
            resolve();
        }

        function onError(error: Error): void {
            socket.off('listening', onListening);
            reject(error);
        }

        socket.once('error', onError);
        socket.once('listening', onListening);
        socket.bind(localPort);
    }).catch(error => {
        socket.close();
        throw new Error(`Unable to bind UDP request socket to local port ${localPort}: ${(error as Error).message}`);
    });

    return socket;
}

interface SikuResponseWindow {
    accept(message: Buffer, remoteInfo: dgram.RemoteInfo): ParsedSikuPacket | undefined;
    parseSingle(message: Buffer): ParsedSikuPacket;
    readonly discardSummary: string;
    readonly incompleteEcho?: ParsedSikuPacket;
}

async function requestOnce(
    host: string,
    port: number,
    payload: Buffer,
    timeoutMs: number,
    localPort: number,
    responseWindow: SikuResponseWindow,
    bindRequest: (localPort: number) => Promise<SikuRequestSocket> = bindRequestSocket,
    signal?: AbortSignal,
): Promise<ParsedSikuPacket> {
    throwIfAborted(signal);
    const socket = await bindRequest(localPort);

    return new Promise<ParsedSikuPacket>((resolve, reject) => {
        let finished = false;
        // One deadline per send, never extended by unrelated or malformed datagrams.
        const deadline = performance.now() + timeoutMs;
        const timeoutHandle = setTimeout(onTimeout, timeoutMs);
        timeoutHandle.unref?.();

        const cleanup = (): boolean => {
            if (finished) {
                return false;
            }
            finished = true;
            clearTimeout(timeoutHandle);
            signal?.removeEventListener('abort', onAbort);
            closeSocketSafely(socket);
            return true;
        };

        const fail = (error: Error): void => {
            if (cleanup()) {
                reject(error);
            }
        };

        // The receive window ends with a match or our own timeout. Socket errors and
        // aborts go directly to fail(), preserving the original error and its code.
        const finish = (result: ParsedSikuPacket | Error): void => {
            if (!cleanup()) {
                return;
            }
            if (!(result instanceof Error)) {
                resolve(result);
            } else if (responseWindow.incompleteEcho) {
                // Hand the correlated echo to normal write validation instead of resending.
                resolve(responseWindow.incompleteEcho);
            } else {
                result.message += responseWindow.discardSummary;
                reject(result);
            }
        };

        function onTimeout(): void {
            finish(new RequestTimeoutError(`UDP request to ${host}:${port} timed out after ${timeoutMs} ms`));
        }

        function onAbort(): void {
            fail(createAbortError());
        }

        if (signal?.aborted) {
            onAbort();
            return;
        }
        signal?.addEventListener('abort', onAbort, { once: true });
        socket.on('error', fail);
        socket.on('message', (message, remoteInfo) => {
            // A busy event loop can dispatch this message before an overdue timer.
            if (performance.now() >= deadline) {
                onTimeout();
                return;
            }
            const packet = responseWindow.accept(message, remoteInfo);
            if (packet) {
                finish(packet);
            }
        });
        try {
            socket.send(payload, port, host, error => {
                if (error) {
                    fail(error);
                }
            });
        } catch (error) {
            fail(error instanceof Error ? error : new Error(String(error)));
        }
    });
}

async function sendOnce(
    host: string,
    port: number,
    payload: Buffer,
    localPort: number = port,
    bindRequest: (localPort: number) => Promise<SikuRequestSocket> = bindRequestSocket,
    signal?: AbortSignal,
): Promise<void> {
    throwIfAborted(signal);
    const socket = await bindRequest(localPort);

    return new Promise<void>((resolve, reject) => {
        let finished = false;
        const finish = (error?: Error): void => {
            if (finished) {
                return;
            }
            finished = true;
            signal?.removeEventListener('abort', onAbort);
            closeSocketSafely(socket);
            error ? reject(error) : resolve();
        };

        function onAbort(): void {
            finish(createAbortError());
        }

        if (signal?.aborted) {
            onAbort();
            return;
        }
        signal?.addEventListener('abort', onAbort, { once: true });
        socket.on('error', finish);
        socket.send(payload, port, host, error => finish(error ?? undefined));
    });
}

function getParameterCounts(parameters: readonly number[]): Map<number, number> {
    const counts = new Map<number, number>();
    for (const parameter of parameters) {
        counts.set(parameter, (counts.get(parameter) ?? 0) + 1);
    }
    return counts;
}

function validateResponseDeviceId(bytes: Buffer, expectedDeviceId: string, host: string): void {
    // Node's ASCII decoder drops the high bit, so check the original bytes first.
    if (!isAscii(bytes) || decodeAscii(bytes).toUpperCase() !== expectedDeviceId.toUpperCase()) {
        throw new Error(`Device ID mismatch in response from ${host}`);
    }
}

function parseCorrelatedResponse(
    message: Buffer,
    host: string,
    expectedDeviceId: string,
    expectedCounts: ReadonlyMap<number, number>,
): ParsedSikuPacket {
    const packet = parsePacket(message, { unicastResponse: true });
    if (!packet.checksumValid) {
        throw new Error(`Invalid checksum in response from ${host}`);
    }
    validateResponseDeviceId(packet.deviceIdBytes, expectedDeviceId, host);

    // The shared port can receive delayed polls. Match the exact multiset, including
    // unsupported markers, without relying on the order in which the device replies.
    const remaining = new Map(expectedCounts);
    for (const { parameter, value, unsupported } of packet.entries) {
        if (!unsupported && parameter === SIKU_PARAMETER_DEVICE_ID) {
            validateResponseDeviceId(value, expectedDeviceId, host);
        }
        const count = remaining.get(parameter);
        if (count === undefined) {
            throw new Error(
                `Response from ${host} contains unexpected parameter 0x${parameter.toString(16).padStart(4, '0')}`,
            );
        }
        if (count === 1) {
            remaining.delete(parameter);
        } else {
            remaining.set(parameter, count - 1);
        }
    }
    const [missing] = remaining.keys();
    if (missing !== undefined) {
        throw new Error(`Response from ${host} is missing parameter 0x${missing.toString(16).padStart(4, '0')}`);
    }
    return packet;
}

function createResponseWindow(
    host: string,
    port: number,
    operation: SikuFunction.Read | SikuFunction.ReadWrite,
    parseResponse: (message: Buffer) => ParsedSikuPacket,
): SikuResponseWindow {
    // Keep bounded diagnostics across attempts, even if a later attempt is silent.
    let discarded = 0;
    let lastRejection: string | undefined;
    let incompleteEcho: ParsedSikuPacket | undefined;
    const discard = (reason: string): undefined => {
        discarded++;
        lastRejection = reason;
        return undefined;
    };
    const parse = (message: Buffer, canWait: boolean): ParsedSikuPacket => {
        const packet = parseResponse(message);
        const empty = packet.entries.find(entry => !entry.unsupported && entry.value.length === 0);
        if (!empty) {
            return packet;
        }
        // Only a fully correlated echo may suppress a retry. A later complete
        // response in the same window still wins over an empty one.
        if (operation === SikuFunction.ReadWrite) {
            if (!canWait) {
                return packet;
            }
            incompleteEcho = packet;
        }
        throw new Error(`Empty value for parameter 0x${empty.parameter.toString(16).padStart(4, '0')} from ${host}`);
    };
    return {
        accept(message, remoteInfo) {
            if (remoteInfo.address !== host || remoteInfo.port !== port) {
                return discard(`Unexpected UDP source ${remoteInfo.address}:${remoteInfo.port}`);
            }
            try {
                return parse(message, true);
            } catch (error) {
                return discard(error instanceof Error ? error.message : String(error));
            }
        },
        parseSingle(message) {
            return parse(message, false);
        },
        get incompleteEcho() {
            return incompleteEcho;
        },
        get discardSummary() {
            return lastRejection ? `; discarded ${discarded} response(s), last: ${lastRejection}` : '';
        },
    };
}

async function executeRequestWithRetries(
    options: SikuReadDeviceOptions | SikuWriteDeviceOptions,
    operation: SikuFunction.Read | SikuFunction.ReadWrite,
    payload: Buffer,
    dependencies: SikuNetworkDependencies,
): Promise<ParsedSikuPacket> {
    const {
        host,
        port = SIKU_DEFAULT_PORT,
        localPort = port,
        timeoutMs = SIKU_REQUEST_TIMEOUT_MS,
        retryDelaysMs = SIKU_REQUEST_RETRY_DELAYS_MS,
        deviceId,
        signal,
    } = options;
    const expectedCounts = getParameterCounts(options.parameters.map(entry => entry.parameter));
    const responseWindow = createResponseWindow(host, port, operation, message =>
        parseCorrelatedResponse(message, host, deviceId, expectedCounts),
    );
    let lastError: Error | undefined;

    for (const retryDelay of retryDelaysMs) {
        try {
            throwIfAborted(signal);
            if (retryDelay > 0) {
                await waitForDelay(retryDelay, dependencies.timer, signal);
            }

            if (dependencies.requestOnce) {
                // A single-response transport has no open socket to continue listening on.
                const message = await dependencies.requestOnce(host, port, payload, timeoutMs, localPort, signal);
                return responseWindow.parseSingle(message);
            }
            return await requestOnce(
                host,
                port,
                payload,
                timeoutMs,
                localPort,
                responseWindow,
                dependencies.bindRequestSocket,
                signal,
            );
        } catch (error) {
            if (isAbortError(error) || responseWindow.incompleteEcho) {
                throw error;
            }
            lastError = error instanceof Error ? error : new Error(String(error));
        }
    }

    throw lastError ?? new Error(`Unable to communicate with ${host}`);
}

function normalizeWriteValue(value: SikuWriteRequestEntry['value']): Buffer {
    if (Buffer.isBuffer(value)) {
        return Buffer.from(value);
    }
    if (value instanceof Uint8Array) {
        return Buffer.from(value);
    }

    return Buffer.from(value);
}

export class RequestTimeoutError extends Error {}

class RtcTimeEchoMismatch extends Error {}

function validateWriteEcho(packet: ParsedSikuPacket, parameters: readonly SikuWriteRequestEntry[], host: string): void {
    // Every occurrence needs its own echo, even when values repeat or arrive out of order.
    const remaining = new Set(packet.entries);
    for (const parameter of parameters) {
        const expectedValue = normalizeWriteValue(parameter.value);
        const candidates = [...remaining].filter(entry => entry.parameter === parameter.parameter);
        const entry = candidates.find(candidate => candidate.value.equals(expectedValue)) ?? candidates[0];
        if (!entry) {
            throw new Error(
                `Write response from ${host} does not contain parameter 0x${parameter.parameter.toString(16).padStart(4, '0')}`,
            );
        }
        if (entry.unsupported) {
            throw new Error(
                `Write response from ${host} marked parameter 0x${parameter.parameter.toString(16).padStart(4, '0')} as unsupported`,
            );
        }

        remaining.delete(entry);
        if (!entry.value.equals(expectedValue)) {
            const EchoError = parameter.parameter === SIKU_PARAMETER_RTC_TIME ? RtcTimeEchoMismatch : Error;
            throw new EchoError(
                `Write response mismatch for parameter 0x${parameter.parameter.toString(16).padStart(4, '0')} from ${host}`,
            );
        }
    }
}

/**
 * Returns whether a discovery message is only the local broadcast echo and should be ignored.
 *
 * @param message - Raw UDP payload
 * @param remoteInfo - Sender information for the datagram
 * @param localAddresses - Known local IPv4 addresses of the current host
 * @param boundPort - Local UDP port that the discovery socket is bound to
 * @param discoveryPacket - Original discovery request packet
 */
export function isDiscoverySelfEcho(
    message: Buffer,
    remoteInfo: Pick<dgram.RemoteInfo, 'address' | 'port'>,
    localAddresses: ReadonlySet<string>,
    boundPort: number,
    discoveryPacket: Buffer,
): boolean {
    if (message.equals(discoveryPacket)) {
        return true;
    }

    return localAddresses.has(remoteInfo.address) && remoteInfo.port === boundPort;
}

/**
 * Parses a discovery response into a normalized device descriptor.
 *
 * @param message - Raw UDP discovery response
 * @param remoteInfo - Sender information for the datagram
 * @param receivedAt - Timestamp used for deterministic tests and logging
 */
export function parseDiscoveryResponse(
    message: Buffer,
    remoteInfo: Pick<dgram.RemoteInfo, 'address' | 'port'>,
    receivedAt: Date = new Date(),
): SikuDiscoveredDevice | null {
    let parsed: ParsedSikuPacket;
    try {
        parsed = parsePacket(message);
    } catch {
        return null;
    }

    if (!parsed.checksumValid || parsed.functionCode !== SikuFunction.Response) {
        return null;
    }

    const idEntry = parsed.entries.find(entry => entry.parameter === SIKU_PARAMETER_DEVICE_ID && !entry.unsupported);
    const deviceTypeEntry = parsed.entries.find(
        entry => entry.parameter === SIKU_PARAMETER_DEVICE_TYPE && !entry.unsupported,
    );
    const deviceId = decodeAscii(idEntry?.value ?? parsed.deviceIdBytes).toUpperCase();
    if (!/^[0-9A-F]{16}$/u.test(deviceId)) {
        return null;
    }

    return {
        host: remoteInfo.address,
        port: remoteInfo.port,
        deviceId,
        deviceTypeCode: deviceTypeEntry ? decodeUnsignedLE(deviceTypeEntry.value) : null,
        deviceTypeHex: deviceTypeEntry ? toHex(deviceTypeEntry.value) : null,
        receivedAt: receivedAt.toISOString(),
    };
}

/**
 * Reads one or more parameters from a specific device.
 *
 * @param options - Request target and parameter definition
 * @param dependencies - Optional injected network dependencies for tests
 */
export async function readDevicePacket(
    options: SikuReadDeviceOptions,
    dependencies: SikuNetworkDependencies = {},
): Promise<ParsedSikuPacket> {
    const payload = buildReadPacket(options.deviceId, options.password, options.parameters);

    return executeRequestWithRetries(options, SikuFunction.Read, payload, dependencies);
}

/**
 * Writes one or more parameters using function 0x03 and validates the echoed response.
 *
 * @param options - Request target and parameter/value definition
 * @param dependencies - Optional injected network dependencies for tests
 */
export async function writeDevicePacket(
    options: SikuWriteDeviceOptions,
    dependencies: SikuNetworkDependencies = {},
): Promise<ParsedSikuPacket> {
    const payload = buildWritePacket(options.deviceId, options.password, SikuFunction.ReadWrite, options.parameters);

    const packet = await executeRequestWithRetries(options, SikuFunction.ReadWrite, payload, dependencies);

    validateWriteEcho(packet, options.parameters, options.host);
    return packet;
}

/**
 * Set the clock inside the network queue. A ticking clock may echo a different second.
 *
 * @param options - Device and transport settings
 * @param dependencies - Network dependencies for tests
 * @param now - Local reference clock
 */
export async function synchronizeRtc(
    options: Omit<SikuWriteDeviceOptions, 'parameters'>,
    dependencies: SikuNetworkDependencies = {},
    now: () => Date = () => new Date(),
): Promise<Date> {
    const target = now();
    try {
        await writeDevicePacket(
            {
                ...options,
                // Never resend an aging clock value after a lost response.
                retryDelaysMs: [0],
                parameters: [
                    { parameter: SIKU_PARAMETER_RTC_TIME, value: encodeRtcTime(target) },
                    { parameter: SIKU_PARAMETER_RTC_CALENDAR, value: encodeRtcCalendar(target) },
                ],
            },
            dependencies,
        );
    } catch (error) {
        if (!(error instanceof RtcTimeEchoMismatch || error instanceof RequestTimeoutError)) {
            throw error;
        }
        const packet = await readDevicePacket(
            {
                ...options,
                retryDelaysMs: [0],
                // An old RTC write echo cannot satisfy this extra read-only field.
                parameters: [...SIKU_TIME_CHECK_PARAMETERS, SIKU_PARAMETER_POWER].map(parameter => ({ parameter })),
            },
            dependencies,
        );
        const snapshot = decodeRtcSnapshot(packet);
        const reference = now();
        if (
            !snapshot.calendarValue.equals(encodeRtcCalendar(reference)) ||
            Math.abs(clockDifferenceMs(snapshot.deviceDate, reference)) > 2000
        ) {
            throw error;
        }
    }
    return target;
}

/**
 * Sends a protocol function 0x02 command exactly once.
 *
 * W-only parameters intentionally do not return an acknowledgement. Retrying them after a timeout
 * could repeat a destructive action, so success here only confirms that the UDP datagram was sent.
 * Callers should verify the resulting readable status separately where possible.
 *
 * @param options - Target, credentials and the single write-only parameter
 * @param dependencies - Optional test/runtime dependency overrides
 */
export async function sendWriteOnlyDevicePacket(
    options: SikuWriteDeviceOptions,
    dependencies: SikuNetworkDependencies = {},
): Promise<void> {
    const port = options.port ?? SIKU_DEFAULT_PORT;
    const localPort = options.localPort ?? port;
    const payload = buildWritePacket(options.deviceId, options.password, SikuFunction.Write, options.parameters);
    const send =
        dependencies.sendOnce ??
        ((targetHost, targetPort, requestPayload, requestLocalPort, requestSignal) =>
            sendOnce(
                targetHost,
                targetPort,
                requestPayload,
                requestLocalPort,
                dependencies.bindRequestSocket,
                requestSignal,
            ));

    await send(options.host, port, payload, localPort, options.signal);
}

export async function discoverDevices(
    options: SikuDiscoveryOptions,
    dependencies: SikuNetworkDependencies = {},
): Promise<SikuDiscoveredDevice[]> {
    const bind = dependencies.bindSocketWithFallback ?? bindSocketWithFallback;
    const now = dependencies.now ?? (() => new Date());
    const localAddresses = (dependencies.getLocalIPv4Addresses ?? getLocalIPv4Addresses)();
    throwIfAborted(options.signal);
    const socket = await bind(options.preferredBindPort ?? SIKU_DEFAULT_PORT);
    const discoveryPasswords = Array.from(
        new Set(options.passwords?.length ? options.passwords : [options.password ?? SIKU_DEFAULT_PASSWORD]),
    ).slice(0, SIKU_DISCOVERY_MAX_PASSWORDS);
    const discoveryPackets = discoveryPasswords.map(password => buildDiscoveryPacket(password));

    try {
        throwIfAborted(options.signal);
        socket.setBroadcast(true);
        const devices = new Map<string, SikuDiscoveredDevice>();

        socket.on('message', (message, remoteInfo) => {
            if (
                discoveryPackets.some(discoveryPacket =>
                    isDiscoverySelfEcho(message, remoteInfo, localAddresses, socket.address().port, discoveryPacket),
                )
            ) {
                return;
            }

            try {
                const device = parseDiscoveryResponse(message, remoteInfo, now());
                if (!device) {
                    return;
                }

                devices.set(device.deviceId, device);
            } catch {
                // Ignore unrelated or malformed UDP packets during discovery.
            }
        });

        const socketError = new Promise<never>((_resolve, reject) => {
            socket.on('error', reject);
        });
        const discoveryWindow = (async (): Promise<void> => {
            await Promise.all(
                discoveryPackets.map(
                    discoveryPacket =>
                        new Promise<void>((resolve, reject) => {
                            socket.send(
                                discoveryPacket,
                                options.port ?? SIKU_DEFAULT_PORT,
                                options.broadcastAddress,
                                error => (error ? reject(error) : resolve()),
                            );
                        }),
                ),
            );
            await waitForDelay(options.timeoutMs ?? SIKU_DISCOVERY_TIMEOUT_MS, dependencies.timer, options.signal);
        })();

        await waitWithSignal(Promise.race([discoveryWindow, socketError]), options.signal);
        return Array.from(devices.values()).sort((left, right) => left.deviceId.localeCompare(right.deviceId));
    } finally {
        closeSocketSafely(socket);
    }
}
