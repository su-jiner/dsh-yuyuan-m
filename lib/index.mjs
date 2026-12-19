import { createRequire } from "node:module";
import { X509Certificate, createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import z from "@deepseek-ai/schemastery";
import { connect, createServer } from "node:net";
import { chmod, copyFile, cp, link, lstat, mkdir, mkdtemp, open, opendir, readFile, readdir, realpath, rename, rm, rmdir, stat, statfs, unlink, writeFile } from "node:fs/promises";
import { performance as performance$1 } from "node:perf_hooks";
import { execFile, spawn } from "node:child_process";
import { appendFileSync, constants, readFileSync } from "node:fs";
import { createSocket } from "node:dgram";
import { arch, cpus, freemem, homedir, hostname, loadavg, networkInterfaces, platform, release, tmpdir, totalmem, uptime } from "node:os";
import { STATUS_CODES, createServer as createServer$1, request } from "node:http";
import { Agent, createServer as createServer$2, request as request$1 } from "node:https";
import { Readable, Transform, finished } from "node:stream";
import { finished as finished$1, pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { createGzip, gzip } from "node:zlib";
import Bonjour from "bonjour-service";
import * as QRCode from "qrcode";
import WebSocket$1, { WebSocket, WebSocketServer } from "ws";
import { Logger, Service } from "@deepseek-ai/cordis";
import { Worker } from "node:worker_threads";
import { connect as connect$1 } from "node:tls";
import { generate } from "selfsigned";
import { boundContextSummary, createUserMessage } from "@deepseek-ai/dsh-llm/message";
import { lookup } from "node:dns/promises";
//#region src/access.ts
/** Stable error categories converted to deliberately terse HTTP responses. */
var AccessError = class extends Error {
	status;
	code;
	constructor(status, code) {
		super(code);
		this.status = status;
		this.code = code;
		this.name = "AccessError";
	}
};
function normalizeClientInstance(value) {
	if (typeof value !== "string") return void 0;
	const trimmed = value.trim().toLowerCase();
	if (trimmed === "") return void 0;
	const hex = trimmed.replace(/-/gu, "");
	return /^[a-f\d]{32}$/u.test(hex) ? hex : void 0;
}
/**
* Fixed-window limiter whose attacker-controlled key table is itself bounded.
* 每个请求都全量扫 Map 太浪费，这里把清理改成按窗口摊销：常规请求只碰目标桶，
* 只有窗口到期或表满时才顺带清一遍过期项。
*/
var BoundedRateLimiter = class {
	limit;
	windowMs;
	maximumKeys;
	buckets = /* @__PURE__ */ new Map();
	nextSweepAt = Number.NEGATIVE_INFINITY;
	constructor(limit, windowMs, maximumKeys) {
		this.limit = limit;
		this.windowMs = windowMs;
		this.maximumKeys = maximumKeys;
	}
	sweep(now) {
		for (const [candidate, bucket] of this.buckets) if (bucket.resetAt <= now) this.buckets.delete(candidate);
		this.nextSweepAt = now + this.windowMs;
	}
	/** Consume one attempt; unknown keys fail closed when the bounded table is full. */
	take(key, now) {
		if (now >= this.nextSweepAt) this.sweep(now);
		const current = this.buckets.get(key);
		if (current === void 0 || current.resetAt <= now) {
			if (current === void 0 && this.buckets.size >= this.maximumKeys) {
				this.sweep(now);
				if (this.buckets.size >= this.maximumKeys) return false;
			}
			this.buckets.set(key, {
				count: 1,
				resetAt: now + this.windowMs
			});
			return true;
		}
		if (current.count >= this.limit) return false;
		current.count += 1;
		return true;
	}
	/** Discard entries that no longer identify an eligible key in a trusted, finite key set. */
	retainKeys(eligible) {
		for (const key of this.buckets.keys()) if (!eligible.has(key)) this.buckets.delete(key);
	}
	/** Current table size, exposed for bounded-state assertions. */
	get size() {
		return this.buckets.size;
	}
};
function opaqueToken() {
	return randomBytes(32).toString("base64url");
}
function digest$1(value) {
	return createHash("sha256").update(value, "utf8").digest();
}
function digestHex(value) {
	return digest$1(value).toString("hex");
}
function matchesDigest(value, expected) {
	return timingSafeEqual(digest$1(value), expected);
}
function normalizeLabel(value) {
	const label = (value ?? "Mobile device").normalize("NFC").trim();
	if (label.length < 1 || label.length > 64 || /[\u0000-\u001f\u007f]/u.test(label)) throw new AccessError(400, "invalid_request");
	return label;
}
function normalizeOptionalMetadata(value, maximum) {
	if (value === void 0) return void 0;
	const normalized = value.normalize("NFC").trim();
	if (normalized.length < 1 || normalized.length > maximum || /[\u0000-\u001f\u007f]/u.test(normalized)) throw new AccessError(400, "invalid_request");
	return normalized;
}
function publicDevice(device) {
	return Object.freeze({
		id: device.id,
		label: device.label,
		createdAt: device.createdAt,
		expiresAt: device.expiresAt,
		lastSeenAt: device.lastSeenAt,
		...device.model === void 0 ? {} : { model: device.model },
		...device.platform === void 0 ? {} : { platform: device.platform },
		...device.revokedAt === void 0 ? {} : { revokedAt: device.revokedAt }
	});
}
/** Pairing, persistent-device, short-Session, revocation, and CSRF state machine. */
var AccessController = class {
	store;
	options;
	now;
	pairLimiter;
	devices = [];
	pairingWindow;
	pairPending = false;
	sessions = /* @__PURE__ */ new Map();
	sessionEndedListeners = /* @__PURE__ */ new Set();
	mutation = Promise.resolve();
	initialized = false;
	closing = false;
	closeTask;
	constructor(store, options) {
		this.store = store;
		this.options = options;
		this.now = options.now ?? Date.now;
		this.pairLimiter = new BoundedRateLimiter(options.maxPairingAttempts, options.rateLimitWindowMs, options.maxRateLimitKeys);
	}
	/** Load and validate digest-only durable state before accepting traffic. */
	async initialize() {
		if (this.initialized || this.closing) throw new Error("access controller cannot be initialized again");
		const snapshot = await this.store.load();
		const devices = snapshot.devices.filter((device) => device.revokedAt === void 0);
		if (devices.length > this.options.maxDevices) throw new Error("device state exceeds configured maxDevices");
		if (devices.length !== snapshot.devices.length) await this.store.save(this.snapshot(devices));
		this.devices = devices;
		this.initialized = true;
	}
	requireInitialized() {
		if (!this.initialized || this.closing) throw new Error("access controller is not available");
	}
	/**
	* Re-read the durable device snapshot so pairings written by another gateway
	* (LAN <-> remote <-> P2P share one device file) become visible without a restart.
	* Existing in-memory sessions stay valid; revoked/expired devices drop out.
	*/
	async reloadDevices() {
		if (!this.initialized || this.closing) return;
		await this.exclusive(async () => {
			if (this.closing) return;
			let snapshot;
			try {
				snapshot = await this.store.load();
			} catch {
				return;
			}
			const freshest = /* @__PURE__ */ new Map();
			for (const device of this.devices) freshest.set(device.id, device);
			for (const device of snapshot.devices) {
				if (device.revokedAt !== void 0) continue;
				const existing = freshest.get(device.id);
				if (existing === void 0 || device.lastSeenAt >= existing.lastSeenAt) freshest.set(device.id, device);
			}
			const liveDeviceIds = new Set([...this.sessions.values()].map((session) => session.deviceId));
			const next = [...snapshot.devices].filter((device) => device.revokedAt === void 0);
			const nextIds = new Set(next.map((device) => device.id));
			for (const [id, device] of freshest) if (!nextIds.has(id) && liveDeviceIds.has(id)) {
				next.push(device);
				nextIds.add(id);
			}
			this.devices = next.slice(0, this.options.maxDevices);
		});
	}
	async exclusive(operation) {
		const prior = this.mutation;
		let release;
		this.mutation = new Promise((resolve) => {
			release = resolve;
		});
		await prior;
		try {
			return await operation();
		} finally {
			release();
		}
	}
	snapshot(devices) {
		return Object.freeze({
			version: 2,
			devices: Object.freeze([...devices])
		});
	}
	nativeIdentity(device) {
		const nativeInstanceId = device.nativeInstanceId ?? this.options.legacyInstanceId ?? this.options.pairingInstanceId;
		return nativeInstanceId === void 0 ? {} : { nativeInstanceId };
	}
	emitSessionEnded(session, reason) {
		const authorization = Object.freeze({
			sessionKey: session.key,
			deviceId: session.deviceId,
			expiresAt: session.expiresAt
		});
		for (const listener of this.sessionEndedListeners) listener(authorization, reason);
	}
	removeSession(key, reason) {
		const session = this.sessions.get(key);
		if (session === void 0) return;
		this.sessions.delete(key);
		this.emitSessionEnded(session, reason);
	}
	pruneSessions(now) {
		for (const [key, session] of this.sessions) if (session.expiresAt <= now) this.removeSession(key, "expired");
	}
	createSession(device, now) {
		this.pruneSessions(now);
		if (this.sessions.size >= this.options.maxSessions) {
			let oldest;
			for (const session of this.sessions.values()) if (oldest === void 0 || session.createdAt < oldest.createdAt) oldest = session;
			if (oldest !== void 0) this.removeSession(oldest.key, "evicted");
		}
		const sessionToken = opaqueToken();
		const csrfToken = opaqueToken();
		const key = digestHex(sessionToken);
		const record = Object.freeze({
			key,
			deviceId: device.id,
			csrfDigest: digest$1(csrfToken),
			createdAt: now,
			expiresAt: Math.min(now + this.options.sessionTtlMs, device.expiresAt)
		});
		this.sessions.set(key, record);
		return Object.freeze({
			...this.nativeIdentity(device),
			deviceId: device.id,
			sessionToken,
			csrfToken,
			sessionExpiresAt: record.expiresAt
		});
	}
	/** Open one short pairing window and return its one-time secret to a loopback caller only. */
	async openPairing(requestedTtlMs) {
		this.requireInitialized();
		return this.exclusive(async () => {
			const ttl = requestedTtlMs ?? this.options.pairingTtlMs;
			if (!Number.isSafeInteger(ttl) || ttl < 1e4 || ttl > this.options.pairingTtlMs) throw new AccessError(400, "invalid_request");
			const token = opaqueToken();
			const expiresAt = this.now() + ttl;
			this.pairingWindow = Object.freeze({
				digest: digest$1(token),
				expiresAt
			});
			return Object.freeze({
				token,
				expiresAt
			});
		});
	}
	/** Limit invalid guesses by peer without letting them consume a valid one-time secret's admission. */
	rejectPairingAttempt(sourceKey, now) {
		if (!this.pairLimiter.take(sourceKey, now)) throw new AccessError(429, "rate_limited");
		throw new AccessError(401, "pairing_expired");
	}
	/** Consume the pairing window exactly once and persist only the device-token digest. */
	async pair(sourceKey, token, label, model, platform, clientInstance, pairingInstanceId) {
		const effectivePairingInstanceId = pairingInstanceId ?? this.options.pairingInstanceId;
		this.requireInitialized();
		const initialNow = this.now();
		const initialWindow = this.pairingWindow;
		if (token.length > 512 || initialWindow === void 0 || initialWindow.expiresAt <= initialNow || !matchesDigest(token, initialWindow.digest)) this.rejectPairingAttempt(sourceKey, initialNow);
		if (this.pairPending) throw new AccessError(429, "rate_limited");
		this.pairPending = true;
		try {
			return await this.exclusive(async () => {
				const now = this.now();
				const window = this.pairingWindow;
				if (window === void 0 || window.expiresAt <= now || !matchesDigest(token, window.digest)) {
					if (window !== void 0 && window.expiresAt <= now) this.pairingWindow = void 0;
					this.rejectPairingAttempt(sourceKey, now);
				}
				this.pairingWindow = void 0;
				const active = this.devices.filter((device) => device.revokedAt === void 0 && device.expiresAt > now);
				const normalizedClient = normalizeClientInstance(clientInstance);
				const previous = normalizedClient === void 0 ? void 0 : active.find((candidate) => candidate.clientInstance === normalizedClient);
				if (previous === void 0 && active.length >= this.options.maxDevices) throw new AccessError(409, "device_limit");
				const deviceToken = opaqueToken();
				const normalizedModel = normalizeOptionalMetadata(model, 64);
				const normalizedPlatform = normalizeOptionalMetadata(platform, 16);
				const device = previous === void 0 ? Object.freeze({
					id: randomBytes(16).toString("hex"),
					label: normalizeLabel(label),
					tokenDigest: digestHex(deviceToken),
					createdAt: now,
					expiresAt: now + this.options.deviceTtlMs,
					lastSeenAt: now,
					...normalizedModel === void 0 ? {} : { model: normalizedModel },
					...normalizedPlatform === void 0 ? {} : { platform: normalizedPlatform },
					...normalizedClient === void 0 ? {} : { clientInstance: normalizedClient },
					...effectivePairingInstanceId === void 0 ? {} : { nativeInstanceId: effectivePairingInstanceId }
				}) : Object.freeze({
					...previous,
					label: normalizeLabel(label),
					tokenDigest: digestHex(deviceToken),
					lastSeenAt: now,
					expiresAt: now + this.options.deviceTtlMs,
					...normalizedModel === void 0 ? {} : { model: normalizedModel },
					...normalizedPlatform === void 0 ? {} : { platform: normalizedPlatform },
					...normalizedClient === void 0 ? {} : { clientInstance: normalizedClient },
					...effectivePairingInstanceId === void 0 ? {} : { nativeInstanceId: effectivePairingInstanceId }
				});
				const next = [...this.devices.filter((candidate) => candidate.revokedAt === void 0 && candidate.expiresAt > now && (previous === void 0 || candidate.id !== previous.id)), device];
				await this.store.save(this.snapshot(next));
				this.devices = next;
				const session = this.createSession(device, now);
				return Object.freeze({
					...session,
					deviceToken,
					deviceExpiresAt: device.expiresAt
				});
			});
		} finally {
			this.pairPending = false;
		}
	}
	/**
	* Exchange a valid persistent device credential for a new short Session.
	*
	* Metadata reported by newer clients is merged here so paired devices created
	* before hardware reporting existed pick up their real name and model on the
	* next reconnect, without a re-pair.
	*/
	async renew(deviceToken, metadata) {
		this.requireInitialized();
		return this.exclusive(async () => {
			const now = this.now();
			const device = this.requireDevice(deviceToken, now);
			const index = this.devices.indexOf(device);
			const label = metadata?.label === void 0 ? void 0 : normalizeLabel(metadata.label);
			const model = metadata?.model === void 0 ? void 0 : normalizeOptionalMetadata(metadata.model, 64);
			const platform = metadata?.platform === void 0 ? void 0 : normalizeOptionalMetadata(metadata.platform, 16);
			const updated = Object.freeze({
				...device,
				lastSeenAt: now,
				...label === void 0 ? {} : { label },
				...model === void 0 ? {} : { model },
				...platform === void 0 ? {} : { platform }
			});
			const next = [...this.devices];
			next[index] = updated;
			await this.store.save(this.snapshot(next));
			this.devices = next;
			return this.createSession(updated, now);
		});
	}
	/** Validate a persistent device credential without consuming a Session slot. */
	async probe(deviceToken) {
		this.requireInitialized();
		return this.exclusive(async () => {
			const now = this.now();
			const device = this.requireDevice(deviceToken, now);
			const index = this.devices.indexOf(device);
			const updated = Object.freeze({
				...device,
				lastSeenAt: now
			});
			const next = [...this.devices];
			next[index] = updated;
			await this.store.save(this.snapshot(next));
			this.devices = next;
			return Object.freeze({
				...this.nativeIdentity(device),
				deviceId: device.id,
				deviceExpiresAt: device.expiresAt
			});
		});
	}
	/** Validate a device credential without writing state or opening a Session. */
	authorizeDevice(deviceToken) {
		this.requireInitialized();
		const device = this.requireDevice(deviceToken, this.now());
		return Object.freeze({
			...this.nativeIdentity(device),
			deviceId: device.id,
			deviceExpiresAt: device.expiresAt
		});
	}
	requireDevice(deviceToken, now) {
		if (deviceToken.length > 512) throw new AccessError(401, "device_unknown");
		const tokenDigest = digest$1(deviceToken);
		const device = this.devices.find((candidate) => timingSafeEqual(Buffer.from(candidate.tokenDigest, "hex"), tokenDigest));
		if (device === void 0) throw new AccessError(401, "device_unknown");
		if (device.revokedAt !== void 0) throw new AccessError(401, "device_revoked");
		if (device.expiresAt <= now) throw new AccessError(401, "device_expired");
		return device;
	}
	/** Resolve a short Session Cookie without revealing whether device or Session failed. */
	authorizeSession(sessionToken) {
		this.requireInitialized();
		if (sessionToken.length > 512) throw new AccessError(401, "authentication_failed");
		const now = this.now();
		this.pruneSessions(now);
		const key = digestHex(sessionToken);
		const session = this.sessions.get(key);
		const device = session === void 0 ? void 0 : this.devices.find((candidate) => candidate.id === session.deviceId);
		if (session === void 0 || device === void 0 || device.revokedAt !== void 0 || device.expiresAt <= now) {
			if (session !== void 0) this.removeSession(session.key, "expired");
			throw new AccessError(401, "authentication_failed");
		}
		return Object.freeze({
			sessionKey: key,
			deviceId: session.deviceId,
			expiresAt: session.expiresAt
		});
	}
	/** Require the Session-bound anti-CSRF value for an authenticated mutation. */
	assertCsrf(authorization, csrfToken) {
		const session = this.sessions.get(authorization.sessionKey);
		if (session === void 0 || csrfToken === void 0 || csrfToken.length > 512 || !matchesDigest(csrfToken, session.csrfDigest)) throw new AccessError(403, "forbidden");
	}
	/** End one short Session and notify the gateway to abort its attached work. */
	logout(authorization) {
		this.removeSession(authorization.sessionKey, "logout");
	}
	/** Durably delete the device, then end every Session owned by that device. */
	async revokeDevice(deviceId) {
		this.requireInitialized();
		return this.exclusive(async () => {
			const next = this.devices.filter((device) => device.id !== deviceId);
			if (next.length === this.devices.length) return false;
			await this.store.save(this.snapshot(next));
			this.devices = next;
			for (const [key, session] of this.sessions) if (session.deviceId === deviceId) this.removeSession(key, "revoked");
			return true;
		});
	}
	/** Remove every persistent credential and terminate every active Session. */
	async resetDevices() {
		this.requireInitialized();
		await this.exclusive(async () => {
			await this.store.save(this.snapshot([]));
			this.devices = [];
			for (const key of [...this.sessions.keys()]) this.removeSession(key, "revoked");
			this.pairingWindow = void 0;
		});
	}
	/** Safe metadata for the loopback administration surface. */
	listDevices() {
		this.requireInitialized();
		return Object.freeze(this.devices.map(publicDevice));
	}
	/** Pairing status without exposing the one-time secret. */
	pairingStatus() {
		this.requireInitialized();
		const window = this.pairingWindow;
		if (window === void 0 || window.expiresAt <= this.now()) {
			this.pairingWindow = void 0;
			return Object.freeze({ open: false });
		}
		return Object.freeze({
			open: true,
			expiresAt: window.expiresAt
		});
	}
	/** Subscribe gateway resources to Session logout, expiry, eviction, and device revocation. */
	onSessionEnded(listener) {
		this.sessionEndedListeners.add(listener);
		return () => {
			this.sessionEndedListeners.delete(listener);
		};
	}
	/** Stop new operations, drain durable mutations, then clear volatile credentials. */
	close() {
		if (this.closeTask !== void 0) return this.closeTask;
		this.closing = true;
		this.closeTask = this.finishClose();
		return this.closeTask;
	}
	async finishClose() {
		await this.mutation;
		this.pairingWindow = void 0;
		for (const key of [...this.sessions.keys()]) this.removeSession(key, "expired");
		this.sessionEndedListeners.clear();
		this.initialized = false;
	}
	/** Bounded volatile-state metrics for tests and local status. */
	metrics() {
		return Object.freeze({
			sessions: this.sessions.size,
			rateLimitKeys: this.pairLimiter.size
		});
	}
};
//#endregion
//#region src/ip.ts
/**
* Browser-safe IP literal classification.
*
* `node:net` cannot be imported from the browser Client face, so the pure
* predicate lives here instead. Semantics are deliberately identical to
* `net.isIP`: strict dotted-quad IPv4 (no leading zeros, no signs, no
* whitespace), IPv6 with at most one `::`, at most four hex digits per group,
* an optional dotted-quad tail in the final position, and an optional
* non-empty zone id after a single `%`.
*
* This module is dependency-free and side-effect-free on purpose: it is the
* single classification source shared by every face of the plugin — the Node
* side (`config.ts`, `cloudflared-tunnel.ts`, `origin-proxy-config.ts`,
* `vps-deploy.ts`, `gateway.ts`, `network.ts`, `frp-config.ts`) and the browser
* Client face that cannot reach `node:net` — so both classify a given literal
* identically. Callers rely on the strict reading above and never post-process
* the literal afterwards, so changing the accept/reject boundary here changes
* it everywhere, which is the intended contract.
*/
/** Strict dotted-quad IPv4: POSIX `inet_pton` rules, so `01.1.1.1` is rejected. */
function isStrictIpv4(value) {
	const parts = value.split(".");
	if (parts.length !== 4) return false;
	for (const part of parts) {
		if (!/^(?:0|[1-9][0-9]{0,2})$/u.test(part)) return false;
		if (Number(part) > 255) return false;
	}
	return true;
}
/**
* Count the 16-bit groups one side of an IPv6 address occupies.
*
* A dotted-quad tail counts as two groups and is accepted only where the caller
* allows it — that is, only in the final label of the whole address.
*
* @returns the group count, or `-1` when any label is malformed.
*/
function countIpv6Groups(labels, allowDottedQuad) {
	let groups = 0;
	for (let index = 0; index < labels.length; index += 1) {
		const label = labels[index];
		if (label.includes(".")) {
			if (index !== labels.length - 1 || !allowDottedQuad || !isStrictIpv4(label)) return -1;
			groups += 2;
			continue;
		}
		if (!/^[\da-f]{1,4}$/iu.test(label)) return -1;
		groups += 1;
	}
	return groups;
}
/**
* Classify an IP literal.
*
* @param value - candidate address; non-strings are never an IP.
* @returns `4` for IPv4, `6` for IPv6, `0` when the value is neither.
*/
function isIP(value) {
	if (typeof value !== "string") return 0;
	if (isStrictIpv4(value)) return 4;
	let text = value;
	const zone = text.indexOf("%");
	if (zone !== -1) {
		const suffix = text.slice(zone + 1);
		if (suffix.length === 0 || suffix.includes("%")) return 0;
		text = text.slice(0, zone);
	}
	if (text.length === 0) return 0;
	const halves = text.split("::");
	if (halves.length > 2) return 0;
	if (halves.length === 1) return countIpv6Groups(text.split(":"), true) === 8 ? 6 : 0;
	const leftText = halves[0];
	const rightText = halves[1];
	const left = leftText === "" ? [] : leftText.split(":");
	const right = rightText === "" ? [] : rightText.split(":");
	const leftGroups = countIpv6Groups(left, false);
	const rightGroups = countIpv6Groups(right, right.length > 0);
	if (leftGroups < 0 || rightGroups < 0) return 0;
	return leftGroups + rightGroups >= 8 ? 0 : 6;
}
//#endregion
//#region src/network.ts
function parseIpv4$1(address) {
	const parts = address.split(".");
	if (parts.length !== 4) throw new Error(`invalid IPv4 address ${JSON.stringify(address)}`);
	let value = 0n;
	for (const part of parts) {
		if (!/^\d{1,3}$/u.test(part)) throw new Error(`invalid IPv4 address ${JSON.stringify(address)}`);
		const octet = Number(part);
		if (octet > 255) throw new Error(`invalid IPv4 address ${JSON.stringify(address)}`);
		value = value << 8n | BigInt(octet);
	}
	return value;
}
function parseIpv6Part(part, address) {
	if (part.includes(".")) {
		const ipv4 = parseIpv4$1(part);
		return [Number(ipv4 >> 16n & 65535n), Number(ipv4 & 65535n)];
	}
	if (!/^[\da-f]{1,4}$/iu.test(part)) throw new Error(`invalid IPv6 address ${JSON.stringify(address)}`);
	return [Number.parseInt(part, 16)];
}
function parseIpv6(address) {
	const withoutZone = address.split("%", 1)[0] ?? address;
	if (withoutZone.split("::").length > 2) throw new Error(`invalid IPv6 address ${JSON.stringify(address)}`);
	const [leftText, rightText] = withoutZone.split("::");
	const left = leftText === "" ? [] : leftText.split(":").flatMap((part) => parseIpv6Part(part, address));
	const right = rightText === void 0 || rightText === "" ? [] : rightText.split(":").flatMap((part) => parseIpv6Part(part, address));
	const omitted = 8 - left.length - right.length;
	if (rightText === void 0 ? omitted !== 0 : omitted < 1) throw new Error(`invalid IPv6 address ${JSON.stringify(address)}`);
	const groups = [
		...left,
		...Array.from({ length: omitted }, () => 0),
		...right
	];
	if (groups.length !== 8) throw new Error(`invalid IPv6 address ${JSON.stringify(address)}`);
	return groups.reduce((value, group) => value << 16n | BigInt(group), 0n);
}
function mappedIpv4(address) {
	return /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/iu.exec(address)?.[1];
}
function parseIp(address) {
	const unwrapped = address.startsWith("[") && address.endsWith("]") ? address.slice(1, -1) : address;
	const mapped = mappedIpv4(unwrapped);
	if (mapped !== void 0) return {
		bits: 32,
		value: parseIpv4$1(mapped)
	};
	const version = isIP(unwrapped.split("%", 1)[0] ?? unwrapped);
	if (version === 4) return {
		bits: 32,
		value: parseIpv4$1(unwrapped)
	};
	if (version === 6) return {
		bits: 128,
		value: parseIpv6(unwrapped)
	};
	throw new Error(`invalid IP address ${JSON.stringify(address)}`);
}
/** Parse and canonicalize one IPv4 or IPv6 CIDR. */
function parseCidr(source) {
	const slash = source.lastIndexOf("/");
	if (slash <= 0 || slash === source.length - 1) throw new Error(`invalid CIDR ${JSON.stringify(source)}`);
	const parsed = parseIp(source.slice(0, slash));
	const prefixText = source.slice(slash + 1);
	if (!/^\d{1,3}$/u.test(prefixText)) throw new Error(`invalid CIDR ${JSON.stringify(source)}`);
	const prefix = Number(prefixText);
	if (prefix > parsed.bits) throw new Error(`invalid CIDR ${JSON.stringify(source)}`);
	const hostBits = BigInt(parsed.bits - prefix);
	const mask = hostBits === BigInt(parsed.bits) ? 0n : (1n << BigInt(parsed.bits)) - 1n ^ (1n << hostBits) - 1n;
	const network = parsed.value & mask;
	if (network !== parsed.value) throw new Error(`CIDR ${JSON.stringify(source)} has host bits set`);
	return Object.freeze({
		bits: parsed.bits,
		network,
		prefix,
		source
	});
}
/** Whether a directly connected socket address belongs to at least one allowed CIDR. */
function addressAllowed(address, cidrs) {
	if (address === void 0) return false;
	let parsed;
	try {
		parsed = parseIp(address);
	} catch {
		return false;
	}
	return cidrs.some((cidr) => {
		if (cidr.bits !== parsed.bits) return false;
		const hostBits = BigInt(cidr.bits - cidr.prefix);
		const mask = hostBits === BigInt(cidr.bits) ? 0n : (1n << BigInt(cidr.bits)) - 1n ^ (1n << hostBits) - 1n;
		return (parsed.value & mask) === cidr.network;
	});
}
/** Whether an IP literal is loopback and therefore eligible for HTTP-only development. */
function isLoopbackAddress(address) {
	try {
		const parsed = parseIp(address);
		if (parsed.bits === 32) return parsed.value >> 24n === 127n;
		return parsed.value === 1n;
	} catch {
		return false;
	}
}
/**
* IPv4 ranges that are never a public VPS endpoint (IANA special-purpose,
* private, shared, loopback, link-local, documentation, benchmark, multicast,
* and reserved space). Kept in sync with Android `RemoteHostPolicy`.
*/
const NON_ROUTABLE_IPV4_RANGES = Object.freeze([
	[0n, 8],
	[167772160n, 8],
	[1681915904n, 10],
	[2130706432n, 8],
	[2851995648n, 16],
	[2886729728n, 12],
	[3221225472n, 24],
	[3221225984n, 24],
	[3223307264n, 24],
	[3224682752n, 24],
	[3227017984n, 24],
	[3232235520n, 16],
	[3232706560n, 24],
	[3323068416n, 15],
	[3325256704n, 24],
	[3405803776n, 24],
	[3758096384n, 4],
	[4026531840n, 4]
]);
function parseStrictIpv4Octets(address) {
	const parts = address.split(".");
	if (parts.length !== 4) return void 0;
	const octets = [];
	for (const part of parts) {
		if (!/^(?:0|[1-9][0-9]{0,2})$/u.test(part)) return void 0;
		const octet = Number(part);
		if (octet > 255) return void 0;
		octets.push(octet);
	}
	return octets;
}
/**
* Whether a dotted-quad IPv4 literal is globally routable and therefore usable
* as a public VPS / remote HTTPS endpoint. Rejects documentation addresses such
* as 203.0.113.10 alongside private, shared, and reserved space.
*/
function isGloballyRoutableIpv4(address) {
	const octets = parseStrictIpv4Octets(address);
	if (octets === void 0) return false;
	const value = BigInt(octets[0]) << 24n | BigInt(octets[1]) << 16n | BigInt(octets[2]) << 8n | BigInt(octets[3]);
	return !NON_ROUTABLE_IPV4_RANGES.some(([network, prefix]) => {
		if (prefix === 0) return true;
		const hostBits = BigInt(32 - prefix);
		const mask = (1n << 32n) - 1n ^ (1n << hostBits) - 1n;
		return (value & mask) === network;
	});
}
/** Parse a bare host or host:port authority without accepting URL components. */
function parseAuthority(source) {
	if (source.trim() !== source || source.length === 0 || /[/?#@\\]/u.test(source)) throw new Error(`invalid public authority ${JSON.stringify(source)}`);
	let url;
	try {
		url = new URL(`https://${source}`);
	} catch {
		throw new Error(`invalid public authority ${JSON.stringify(source)}`);
	}
	if (url.username !== "" || url.password !== "" || url.pathname !== "/" || url.search !== "" || url.hash !== "") throw new Error(`invalid public authority ${JSON.stringify(source)}`);
	const explicitPort = /\]:\d+$/u.test(source) || !source.startsWith("[") && /:\d+$/u.test(source);
	const hostname = url.hostname.toLowerCase();
	const port = explicitPort ? Number(url.port === "" ? 443 : url.port) : void 0;
	if (port !== void 0 && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new Error(`invalid public authority ${JSON.stringify(source)}`);
	return port === void 0 ? Object.freeze({ hostname }) : Object.freeze({
		hostname,
		port
	});
}
function formatHostname(hostname) {
	return hostname.includes(":") && !hostname.startsWith("[") ? `[${hostname}]` : hostname;
}
/** Resolve an authority against the actual listener port. */
function resolveAuthority(spec, listenerPort) {
	return `${formatHostname(spec.hostname)}:${String(spec.port ?? listenerPort)}`;
}
/**
* Parse one externally reachable origin without trusting it.
*
* 远程入口（FRP / Cloudflared / CPolar / Tailscale / 自建源站）在浏览器看来就是
* 一个独立的 origin：Host、Origin 都按它生成。这里只接受干净的 https/http 源，
* 带路径、查询、账号或末尾斜杠的一律丢弃，避免把畸形值变成放行规则。
* @param value - Candidate origin text from a provider status or a pairing payload.
* @returns The normalized entry, or undefined when the value is not a bare origin.
*/
function parsePublicEntry(value) {
	if (typeof value !== "string" || value.length === 0 || value.length > 512 || value.trim() !== value) return void 0;
	let url;
	try {
		url = new URL(value);
	} catch {
		return;
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") return void 0;
	if (url.username !== "" || url.password !== "" || url.pathname !== "/" || url.search !== "" || url.hash !== "") return void 0;
	const tls = url.protocol === "https:";
	const port = url.port === "" ? tls ? "443" : "80" : url.port;
	if (!/^\d+$/u.test(port) || Number(port) < 1 || Number(port) > 65535) return void 0;
	const hostname = url.hostname.toLowerCase();
	if (hostname === "" || hostname === "0.0.0.0" || hostname === "[::]") return void 0;
	return Object.freeze({
		origin: url.origin.toLowerCase(),
		authority: `${hostname}:${port}`,
		tls
	});
}
/** Exact Host/Origin/CIDR policy for the directly exposed listener. */
var RequestTrustPolicy = class {
	cidrs;
	authorities;
	origins;
	scheme;
	/** Authorities derived from the bound listener itself; never mutated after construction. */
	listenerAuthorities;
	/** Origins derived from the bound listener itself; never mutated after construction. */
	listenerOrigins;
	/** Public entries in the order the caller supplied them, for stable diagnostics. */
	publicOriginsValue = Object.freeze([]);
	/** Live source of public entries; re-read per request so a new tunnel is usable at once. */
	dynamicSource;
	/** Last dynamic snapshot key, so repeated requests do not re-parse unchanged entries. */
	dynamicKey = "";
	constructor(specs, listenerPort, cidrs, tls, publicOrigins = []) {
		this.cidrs = cidrs;
		this.scheme = tls ? "https" : "http";
		this.listenerAuthorities = new Set(specs.map((spec) => resolveAuthority(spec, listenerPort).toLowerCase()));
		this.listenerOrigins = new Set([...this.listenerAuthorities].map((authority) => new URL(`${this.scheme}://${authority}`).origin.toLowerCase()));
		this.authorities = new Set(this.listenerAuthorities);
		this.origins = new Set(this.listenerOrigins);
		this.replacePublicOrigins(publicOrigins);
	}
	/**
	* Accept exactly these public origins on top of the listener's own authority.
	*
	* 局域网入口和每一个远程入口都属于同一台 Host：手机无论从哪条路径进来，
	* 浏览器发出的 Host / Origin 都必须被同一条策略接受，否则远程地址一律 403。
	* 因此这里只做“白名单替换”，不做通配——任何未登记的 host 仍然被拒绝。
	* @param values - Public origins such as `https://phone.example.com` or `https://203.0.113.10:38080`.
	*/
	replacePublicOrigins(values) {
		const authorities = new Set(this.listenerAuthorities);
		const origins = new Set(this.listenerOrigins);
		const accepted = [];
		for (const value of values) {
			const entry = parsePublicEntry(value);
			if (entry === void 0) continue;
			if (accepted.includes(entry.origin)) continue;
			accepted.push(entry.origin);
			authorities.add(entry.authority);
			origins.add(entry.origin);
		}
		this.publicOriginsValue = Object.freeze(accepted);
		this.authorities.clear();
		for (const authority of authorities) this.authorities.add(authority);
		this.origins.clear();
		for (const origin of origins) this.origins.add(origin);
	}
	/**
	* Read accepted public entries from this source on every request.
	*
	* 远程通道可能在任何时刻变成 ready。若只在启动时登记一次，手机第一次连新地址
	* 就会撞上 403，看起来就是“远程完全不可用”。这里改成按请求实时读取，
	* 只对未变化的快照做一次字符串比较，不产生额外解析开销。
	* @param source - Returns public origins such as `https://phone.example.com`.
	*/
	setDynamicPublicOrigins(source) {
		this.dynamicSource = source;
		this.dynamicKey = "";
		this.refreshDynamicOrigins();
	}
	/** Public origins currently accepted in addition to the listener's own authority. */
	listPublicOrigins() {
		this.refreshDynamicOrigins();
		return this.publicOriginsValue;
	}
	refreshDynamicOrigins() {
		if (this.dynamicSource === void 0) return;
		let values;
		try {
			values = this.dynamicSource();
		} catch {
			values = [];
		}
		const key = values.join("\n");
		if (key === this.dynamicKey) return;
		this.dynamicKey = key;
		this.replacePublicOrigins(values);
	}
	/** Validate the exact Host header after WHATWG authority normalization. */
	acceptsHost(header) {
		return this.canonicalHost(header) !== void 0;
	}
	/** Return the canonical accepted Host authority, otherwise undefined. */
	canonicalHost(header) {
		this.refreshDynamicOrigins();
		if (header === void 0 || /[/?#@\\]/u.test(header)) return void 0;
		let parsed;
		try {
			parsed = new URL(`${this.scheme}://${header}`);
		} catch {
			return;
		}
		if (parsed.pathname !== "/" || parsed.username !== "" || parsed.password !== "") return void 0;
		if (parsed.port !== "") {
			const exact = resolveAuthority({
				hostname: parsed.hostname,
				port: Number(parsed.port)
			}, 80).toLowerCase();
			return this.authorities.has(exact) ? exact : void 0;
		}
		for (const fallback of [this.scheme === "https" ? "443" : "80", this.scheme === "https" ? "80" : "443"]) {
			const candidate = resolveAuthority({
				hostname: parsed.hostname,
				port: Number(fallback)
			}, 80).toLowerCase();
			if (this.authorities.has(candidate)) return candidate;
		}
	}
	/** Validate an exact same-scheme browser Origin. */
	acceptsOrigin(header) {
		return this.canonicalOrigin(header) !== void 0;
	}
	/** Return the canonical accepted Origin, otherwise undefined. */
	canonicalOrigin(header) {
		this.refreshDynamicOrigins();
		if (header === void 0) return void 0;
		let normalized;
		for (const part of header.split(",")) {
			const trimmed = part.trim();
			if (trimmed === "undefined") continue;
			let candidate;
			try {
				const parsed = new URL(trimmed);
				if (parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "" || parsed.username !== "" || parsed.password !== "") return;
				candidate = parsed.origin.toLowerCase();
			} catch {
				return;
			}
			if (!this.origins.has(candidate) || normalized !== void 0) return void 0;
			normalized = candidate;
		}
		return normalized;
	}
};
/**
* Open a plain TCP connection only to learn whether something is listening.
*
* Used by the on-demand self-check so the panel can tell "frps is up" from
* "frps is not listening". A transparent proxy can acknowledge any connect, so
* this result is advisory and never authorises a security decision on its own.
*/
async function probeTcpReachable(host, port, timeoutMs = 1500) {
	if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return false;
	return new Promise((resolveProbe) => {
		let finished = false;
		const socket = connect({
			host,
			port
		});
		const finish = (reachable) => {
			if (finished) return;
			finished = true;
			clearTimeout(timer);
			socket.destroy();
			resolveProbe(reachable);
		};
		const timer = setTimeout(() => {
			finish(false);
		}, timeoutMs);
		timer.unref();
		socket.once("connect", () => {
			finish(true);
		});
		socket.once("error", () => {
			finish(false);
		});
		socket.once("close", () => {
			finish(false);
		});
	});
}
//#endregion
//#region src/websocket-paths.ts
/** Cap the admin-approved extra WebSocket upgrade paths (exact pathnames). */
const MAX_EXTRA_WEBSOCKET_PATHS = 16;
const MAX_WEBSOCKET_PATH_LENGTH = 256;
function fail(code) {
	throw new Error(code);
}
/**
* Validate one exact pathname for proxying. Query strings are matched at
* upgrade time, so only the pathname is stored. Rejects anything the
* gateway cannot match exactly.
*/
function validateWebSocketPath(value) {
	if (typeof value !== "string") fail("websocket_path_invalid");
	const path = value;
	if (path.length === 0 || path.length > 256) fail("websocket_path_invalid");
	if (!path.startsWith("/")) fail("websocket_path_invalid");
	if (/[\s\u0000-\u001f\u007f#?]/u.test(path)) fail("websocket_path_invalid");
	if (path.includes("..")) fail("websocket_path_invalid");
	return path;
}
/** Validate a whole replacement list all-or-nothing; duplicates collapse. */
function normalizeWebSocketPaths(value) {
	if (!Array.isArray(value)) fail("websocket_paths_invalid");
	if (value.length > 16) fail("websocket_paths_invalid");
	const seen = /* @__PURE__ */ new Set();
	for (const entry of value) {
		const path = validateWebSocketPath(entry);
		seen.add(path);
	}
	return [...seen];
}
/** Cap remembered rejected upgrade paths offered for one-click approval. */
const MAX_BLOCKED_UPGRADE_PATHS = 32;
/**
* In-memory log of rejected third-party upgrade paths, shared by every
* gateway instance so the approval UI sees attempts on any listener.
* Bounded and newest-first; a restart clears it (attempts reappear on
* the next blocked handshake).
*/
var BlockedUpgradePathLog = class {
	entries = /* @__PURE__ */ new Map();
	record(pathname) {
		const now = Date.now();
		const stats = this.entries.get(pathname);
		if (stats === void 0) {
			if (this.entries.size >= 32) {
				let oldest;
				for (const [path, entry] of this.entries) if (oldest === void 0 || entry.lastSeen < (this.entries.get(oldest)?.lastSeen ?? 0)) oldest = path;
				if (oldest !== void 0) this.entries.delete(oldest);
			}
			this.entries.set(pathname, {
				attempts: 1,
				firstSeen: now,
				lastSeen: now
			});
			return;
		}
		stats.attempts += 1;
		stats.lastSeen = now;
	}
	report() {
		return [...this.entries].map(([path, stats]) => ({
			path,
			...stats
		})).sort((a, b) => b.lastSeen - a.lastSeen);
	}
};
/** File-backed store shared by every gateway instance (LAN and remote). */
var WebSocketPathStore = class {
	file;
	paths = /* @__PURE__ */ new Set();
	loaded = false;
	constructor(file) {
		this.file = file;
	}
	/** Snapshot for the upgrade check. */
	has(pathname) {
		return this.paths.has(pathname);
	}
	list() {
		return [...this.paths];
	}
	async load() {
		if (!this.loaded) {
			try {
				const raw = JSON.parse(await readFile(this.file, "utf8"));
				this.paths = new Set(normalizeWebSocketPaths(raw.paths ?? []));
			} catch {
				this.paths = /* @__PURE__ */ new Set();
			}
			this.loaded = true;
		}
		return this.list();
	}
	/** Replace the whole list after validating; persists atomically. */
	async replace(paths) {
		const next = normalizeWebSocketPaths([...paths]);
		await mkdir(dirname(this.file), { recursive: true });
		await writeFile(this.file, `${JSON.stringify({ paths: next })}\n`, "utf8");
		this.paths = new Set(next);
		this.loaded = true;
		return this.list();
	}
};
//#endregion
//#region src/extension-worker-config.ts
function integer$2(value, name, fallback, minimum, maximum) {
	const resolved = value ?? fallback;
	if (typeof resolved !== "number" || !Number.isSafeInteger(resolved) || resolved < minimum || resolved > maximum) throw new Error(`hostExecution.${name} must be an integer from ${minimum} through ${maximum}`);
	return resolved;
}
/** Resolve configuration once; reject malformed modes, ids and incoherent stream windows. */
function resolveHostExecution(raw) {
	if (raw !== void 0 && (raw === null || typeof raw !== "object" || Array.isArray(raw))) throw new Error("hostExecution must be an object");
	const value = raw ?? {};
	const mode = value.mode ?? "in-process";
	if (mode !== "worker" && mode !== "in-process") throw new Error("hostExecution.mode is invalid");
	if (value.extensions !== void 0 && (!Array.isArray(value.extensions) || value.extensions.some((id) => typeof id !== "string" || !/^[a-z][a-z0-9-]{0,63}$/u.test(id)) || new Set(value.extensions).size !== value.extensions.length)) throw new Error("hostExecution.extensions must contain unique local extension ids");
	const streamWindowBytes = integer$2(value.streamWindowBytes, "streamWindowBytes", 262144, 1024, 4194304);
	const streamChunkBytes = integer$2(value.streamChunkBytes, "streamChunkBytes", 65536, 1024, streamWindowBytes);
	const streamAggregateBytes = integer$2(value.streamAggregateBytes, "streamAggregateBytes", 1048576, streamWindowBytes, 33554432);
	return Object.freeze({
		mode,
		extensions: value.extensions === void 0 ? void 0 : Object.freeze([...value.extensions]),
		maxWorkers: integer$2(value.maxWorkers, "maxWorkers", 8, 1, 128),
		maxRegistrations: integer$2(value.maxRegistrations, "maxRegistrations", 256, 1, 4096),
		maxOldGenerationSizeMb: integer$2(value.maxOldGenerationSizeMb, "maxOldGenerationSizeMb", 128, 16, 4096),
		maxYoungGenerationSizeMb: integer$2(value.maxYoungGenerationSizeMb, "maxYoungGenerationSizeMb", 16, 1, 512),
		stackSizeMb: integer$2(value.stackSizeMb, "stackSizeMb", 4, 1, 64),
		activationTimeoutMs: integer$2(value.activationTimeoutMs, "activationTimeoutMs", 5e3, 1, 3e5),
		operationTimeoutMs: integer$2(value.operationTimeoutMs, "operationTimeoutMs", 3e4, 1, 3e5),
		cancelGraceMs: integer$2(value.cancelGraceMs, "cancelGraceMs", 250, 1, 3e4),
		streamCancelGraceMs: integer$2(value.streamCancelGraceMs, "streamCancelGraceMs", 1e3, 1, 3e4),
		disposeGraceMs: integer$2(value.disposeGraceMs, "disposeGraceMs", 2e3, 1, 3e4),
		resultMaxBytes: integer$2(value.resultMaxBytes, "resultMaxBytes", 4194304, 1024, 4194304),
		streamWindowBytes,
		streamChunkBytes,
		streamAggregateBytes,
		logWindowMs: integer$2(value.logWindowMs, "logWindowMs", 1e3, 1, 6e4),
		logMessagesPerWindow: integer$2(value.logMessagesPerWindow, "logMessagesPerWindow", 64, 1, 1024),
		logMessageBytes: integer$2(value.logMessageBytes, "logMessageBytes", 4096, 128, 65536)
	});
}
//#endregion
//#region src/config.ts
/** Default HTTPS listener port for the plugin's LAN gateway. */
const DEFAULT_LISTEN_PORT = 6666;
/** Loader-facing defaults; {@link parseGatewayConfig} enforces cross-field security rules. */
const Config = z.object({
	hostExecution: z.object({
		mode: z.union([z.const("in-process"), z.const("worker")]),
		extensions: z.union([z.const(void 0), z.array(String)]),
		maxWorkers: z.natural(),
		maxRegistrations: z.natural(),
		maxOldGenerationSizeMb: z.natural(),
		maxYoungGenerationSizeMb: z.natural(),
		stackSizeMb: z.natural(),
		activationTimeoutMs: z.natural(),
		operationTimeoutMs: z.natural(),
		cancelGraceMs: z.natural(),
		streamCancelGraceMs: z.natural(),
		disposeGraceMs: z.natural(),
		resultMaxBytes: z.natural(),
		streamWindowBytes: z.natural(),
		streamChunkBytes: z.natural(),
		streamAggregateBytes: z.natural(),
		logWindowMs: z.natural(),
		logMessagesPerWindow: z.natural(),
		logMessageBytes: z.natural()
	}),
	setupFile: z.string().hidden(),
	publicOrigin: z.string(),
	listenHost: z.string(),
	listenPort: z.natural().max(65535),
	upstreamOrigin: z.string(),
	publicAuthorities: z.array(String).default(void 0),
	allowedCidrs: z.array(String).default(void 0),
	stateFile: String,
	controlFile: z.string().hidden().required(),
	customCssFile: z.string().hidden(),
	customScriptFile: z.string().hidden(),
	mobileLayoutFile: z.string().hidden(),
	mobileCompatibilityFile: z.string().hidden(),
	excludedClientModules: z.array(String).default([]),
	websocketCompression: z.object({
		paths: z.array(String).default([]),
		maxMessageBytes: z.natural(),
		maxQueuedBytes: z.natural(),
		thresholdBytes: z.natural(),
		concurrencyLimit: z.natural(),
		level: z.natural().max(9)
	}),
	instanceId: z.string().hidden(),
	pairingCaFile: z.string().hidden(),
	pairingCaFingerprint: z.string().hidden(),
	initiallyEnabled: z.boolean().hidden().required(),
	tls: z.object({
		mode: z.union([z.const("provided"), z.const("disabled")]),
		certFile: z.string(),
		keyFile: z.string(),
		caFile: z.string()
	}),
	cpolarSubdomain: z.string(),
	cpolarRegion: z.string(),
	pairingTtlMs: z.natural(),
	deviceTtlMs: z.natural(),
	sessionTtlMs: z.natural(),
	maxDevices: z.natural(),
	maxSessions: z.natural(),
	maxConnections: z.natural(),
	maxActiveRequests: z.natural(),
	maxWebSockets: z.natural(),
	maxBodyBytes: z.natural(),
	upstreamTimeoutMs: z.natural(),
	upstreamApiTimeoutMs: z.natural(),
	rateLimitWindowMs: z.natural(),
	maxPairingAttempts: z.natural(),
	maxRateLimitKeys: z.natural()
});
function integer$1(value, name, fallback, minimum, maximum) {
	const resolved = value ?? fallback;
	if (typeof resolved !== "number" || !Number.isSafeInteger(resolved) || resolved < minimum || resolved > maximum) throw new Error(`${name} must be an integer from ${String(minimum)} through ${String(maximum)}`);
	return resolved;
}
function parseWebSocketCompression(raw) {
	if (raw !== void 0 && (typeof raw !== "object" || raw === null || Array.isArray(raw))) throw new Error("websocketCompression must be an object");
	const value = raw ?? {};
	const maxMessageBytes = integer$1(value.maxMessageBytes, "websocketCompression.maxMessageBytes", 33554432, 1024, 268435456);
	const maxQueuedBytes = integer$1(value.maxQueuedBytes, "websocketCompression.maxQueuedBytes", 67108864, 1024, 268435456);
	if (maxQueuedBytes < maxMessageBytes + 14) throw new Error("websocketCompression.maxQueuedBytes must cover maxMessageBytes and the frame header");
	return Object.freeze({
		paths: Object.freeze(normalizeWebSocketPaths(value.paths ?? [])),
		maxMessageBytes,
		maxQueuedBytes,
		thresholdBytes: integer$1(value.thresholdBytes, "websocketCompression.thresholdBytes", 1024, 0, maxMessageBytes),
		concurrencyLimit: integer$1(value.concurrencyLimit, "websocketCompression.concurrencyLimit", 4, 1, 32),
		level: integer$1(value.level, "websocketCompression.level", 3, 0, 9)
	});
}
function stringArray(value, name) {
	if (!Array.isArray(value) || value.length === 0 || value.some((entry) => typeof entry !== "string")) throw new Error(`${name} must be a non-empty string array`);
	return value;
}
function absoluteFile(value, name) {
	if (typeof value !== "string" || value.length === 0 || !isAbsolute(value)) throw new Error(`${name} must be an absolute file path`);
	return resolve(value);
}
function excludedClientModules(value) {
	if (value === void 0) return Object.freeze([]);
	if (!Array.isArray(value) || value.some((id) => typeof id !== "string" || id.length === 0 || id.trim() !== id)) throw new Error("excludedClientModules must be an array of exact, non-empty client module ids");
	const ids = value;
	if (new Set(ids).size !== ids.length) throw new Error("excludedClientModules must not contain duplicate ids");
	return Object.freeze([...ids]);
}
/** Resolve the hidden runtime-control file independently from gateway configuration. */
function parseControlFile(value) {
	return absoluteFile(value, "controlFile");
}
function parseUpstream(value) {
	const source = value ?? "http://127.0.0.1:3080";
	if (typeof source !== "string") throw new Error("upstreamOrigin must be a string");
	let url;
	try {
		url = new URL(source);
	} catch {
		throw new Error("upstreamOrigin must be an HTTP loopback origin");
	}
	if (url.protocol !== "http:" || !isLoopbackAddress(url.hostname) || url.username !== "" || url.password !== "" || url.pathname !== "/" || url.search !== "" || url.hash !== "" || url.port === "") throw new Error("upstreamOrigin must be an HTTP loopback origin with an explicit port and no path or credentials");
	return url;
}
function parsePublicOrigin$1(value) {
	if (value === void 0) return void 0;
	if (typeof value !== "string" || value.length === 0 || value.trim() !== value) throw new Error("publicOrigin must be an HTTPS origin");
	let url;
	try {
		url = new URL(value);
	} catch {
		throw new Error("publicOrigin must be an HTTPS origin");
	}
	if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.pathname !== "/" || url.search !== "" || url.hash !== "") throw new Error("publicOrigin must be an HTTPS origin with no path or credentials");
	if (url.hostname === "0.0.0.0" || url.hostname === "[::]") throw new Error("publicOrigin must name a reachable host");
	return Object.freeze({
		authority: parseAuthority(url.host),
		port: Number(url.port || "443")
	});
}
function parseTls(value, listenHost) {
	if (value !== void 0 && (value === null || typeof value !== "object" || Array.isArray(value))) throw new Error("tls must be an object");
	const mode = value?.mode ?? "provided";
	if (value?.mode === null || mode !== "provided" && mode !== "disabled") throw new Error("tls.mode must be provided or disabled");
	if (mode === "disabled") {
		if (!isLoopbackAddress(listenHost)) throw new Error("TLS may be disabled only on an IP loopback listener");
		return Object.freeze({ mode });
	}
	return Object.freeze({
		mode,
		certFile: absoluteFile(value?.certFile, "tls.certFile"),
		keyFile: absoluteFile(value?.keyFile, "tls.keyFile"),
		...value?.caFile === void 0 ? {} : { caFile: absoluteFile(value.caFile, "tls.caFile") }
	});
}
/** Parse configuration and reject unsafe topology, credential, and resource combinations. */
function parseGatewayConfig(raw) {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("mobile-access config must be an object");
	const value = raw;
	const publicOrigin = parsePublicOrigin$1(value.publicOrigin);
	if (publicOrigin !== void 0 && value.listenPort !== void 0) throw new Error("publicOrigin cannot be combined with listenPort");
	if (publicOrigin !== void 0 && value.publicAuthorities !== void 0) throw new Error("publicOrigin cannot be combined with publicAuthorities");
	const listenHost = value.listenHost ?? (publicOrigin === void 0 ? "127.0.0.1" : "0.0.0.0");
	if (isIP(listenHost) === 0) throw new Error("listenHost must be an IP literal");
	const listenPort = publicOrigin?.port ?? integer$1(value.listenPort, "listenPort", 6666, 0, 65535);
	const upstreamOrigin = parseUpstream(value.upstreamOrigin);
	const tls = parseTls(value.tls, listenHost);
	if (publicOrigin !== void 0 && tls.mode !== "provided") throw new Error("publicOrigin requires TLS");
	let authorities;
	if (publicOrigin !== void 0) authorities = [publicOrigin.authority];
	else {
		let authoritySources = value.publicAuthorities;
		if (authoritySources === void 0 || authoritySources.length === 0) {
			if (!isLoopbackAddress(listenHost)) throw new Error("publicAuthorities is required for a non-loopback listener");
			authoritySources = [listenHost];
		}
		authorities = authoritySources.map(parseAuthority);
	}
	for (const authority of authorities) {
		if (listenPort === 0 && authority.port !== void 0) throw new Error("explicit public authority ports require a non-zero listenPort");
		if (authority.port !== void 0 && listenPort !== 0 && authority.port !== listenPort) throw new Error("every explicit public authority port must equal listenPort");
	}
	if (new Set(authorities.map((entry) => `${entry.hostname}:${String(entry.port ?? listenPort)}`)).size !== authorities.length) throw new Error("publicAuthorities must not contain duplicates");
	const allowedCidrs = stringArray(value.allowedCidrs ?? (isLoopbackAddress(listenHost) ? ["127.0.0.0/8", "::1/128"] : void 0), "allowedCidrs").map(parseCidr);
	if (new Set(allowedCidrs.map((entry) => `${String(entry.bits)}:${entry.network.toString(16)}:${String(entry.prefix)}`)).size !== allowedCidrs.length) throw new Error("allowedCidrs must not contain duplicates");
	const deviceTtlMs = integer$1(value.deviceTtlMs, "deviceTtlMs", 7776e6, 6e4, 316224e5);
	const sessionTtlMs = integer$1(value.sessionTtlMs, "sessionTtlMs", 288e5, 3e4, 864e5);
	if (sessionTtlMs > deviceTtlMs) throw new Error("sessionTtlMs must not exceed deviceTtlMs");
	return Object.freeze({
		listenHost,
		hostExecution: resolveHostExecution(value.hostExecution),
		listenPort,
		upstreamOrigin,
		authorities: Object.freeze(authorities),
		allowedCidrs: Object.freeze(allowedCidrs),
		stateFile: absoluteFile(value.stateFile, "stateFile"),
		extensionsDir: join(dirname(absoluteFile(value.stateFile, "stateFile")), "extensions"),
		customCssFile: value.customCssFile === void 0 ? join(dirname(absoluteFile(value.stateFile, "stateFile")), "mobile.css") : absoluteFile(value.customCssFile, "customCssFile"),
		customScriptFile: value.customScriptFile === void 0 ? join(dirname(absoluteFile(value.stateFile, "stateFile")), "mobile.js") : absoluteFile(value.customScriptFile, "customScriptFile"),
		mobileLayoutFile: value.mobileLayoutFile === void 0 ? fileURLToPath(new URL("./mobile-layout.js", import.meta.url)) : absoluteFile(value.mobileLayoutFile, "mobileLayoutFile"),
		mobileCompatibilityFile: value.mobileCompatibilityFile === void 0 ? fileURLToPath(new URL("./mobile-compat.js", import.meta.url)) : absoluteFile(value.mobileCompatibilityFile, "mobileCompatibilityFile"),
		excludedClientModules: excludedClientModules(value.excludedClientModules),
		websocketCompression: parseWebSocketCompression(value.websocketCompression),
		instanceId: value.instanceId === void 0 ? createHash("sha256").update(absoluteFile(value.stateFile, "stateFile")).digest("hex") : /^[a-f\d]{64}$/u.test(value.instanceId) ? value.instanceId : (() => {
			throw new Error("instanceId must be a lowercase SHA-256 value");
		})(),
		...value.pairingCaFile === void 0 ? {} : { pairingCaFile: absoluteFile(value.pairingCaFile, "pairingCaFile") },
		...value.pairingCaFingerprint === void 0 ? {} : { pairingCaFingerprint: /^[a-f\d]{64}$/u.test(value.pairingCaFingerprint) ? value.pairingCaFingerprint : (() => {
			throw new Error("pairingCaFingerprint must be a lowercase SHA-256 value");
		})() },
		tls,
		publicTls: tls.mode === "provided",
		discovery: true,
		pairingTtlMs: integer$1(value.pairingTtlMs, "pairingTtlMs", 12e4, 1e4, 6e5),
		deviceTtlMs,
		sessionTtlMs,
		maxDevices: integer$1(value.maxDevices, "maxDevices", 32, 1, 256),
		maxSessions: integer$1(value.maxSessions, "maxSessions", 64, 1, 1024),
		maxConnections: integer$1(value.maxConnections, "maxConnections", 64, 1, 1024),
		maxActiveRequests: integer$1(value.maxActiveRequests, "maxActiveRequests", 32, 1, 1024),
		maxWebSockets: integer$1(value.maxWebSockets, "maxWebSockets", 16, 1, 256),
		maxBodyBytes: integer$1(value.maxBodyBytes, "maxBodyBytes", 167772160, 1024, 268435456),
		upstreamTimeoutMs: integer$1(value.upstreamTimeoutMs, "upstreamTimeoutMs", 3e4, 1e3, 3e5),
		upstreamApiTimeoutMs: integer$1(value.upstreamApiTimeoutMs, "upstreamApiTimeoutMs", 0, 0, 2147483647),
		rateLimitWindowMs: integer$1(value.rateLimitWindowMs, "rateLimitWindowMs", 6e4, 1e3, 36e5),
		maxPairingAttempts: integer$1(value.maxPairingAttempts, "maxPairingAttempts", 8, 1, 100),
		maxRateLimitKeys: integer$1(value.maxRateLimitKeys, "maxRateLimitKeys", 256, 1, 4096)
	});
}
//#endregion
//#region src/exec-file.ts
/** Capture both output streams even when a desktop host wraps execFile without Node's promisify metadata. */
function execFileText(file, args, options = {}) {
	return new Promise((resolve, reject) => {
		execFile(file, [...args], {
			windowsHide: true,
			...options,
			encoding: "utf8"
		}, (error, stdout, stderr) => {
			if (error !== null) {
				reject(error);
				return;
			}
			if (typeof stdout !== "string" || typeof stderr !== "string") {
				reject(/* @__PURE__ */ new Error("subprocess returned invalid text output"));
				return;
			}
			resolve({
				stdout,
				stderr
			});
		});
	});
}
//#endregion
//#region src/private-file.ts
let userSidTask;
function commandFailureDetails(error) {
	if (error === null || typeof error !== "object") return {};
	let descriptors;
	try {
		descriptors = Object.getOwnPropertyDescriptors(error);
	} catch (_error) {
		return {};
	}
	const code = descriptors.code?.value;
	const signal = descriptors.signal?.value;
	const killed = descriptors.killed?.value;
	return {
		...code === null || typeof code === "number" && Number.isSafeInteger(code) || typeof code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/u.test(code) ? { code } : {},
		...signal === null || typeof signal === "string" && /^SIG[A-Z0-9]{1,16}$/u.test(signal) ? { signal } : {},
		...typeof killed === "boolean" ? { killed } : {}
	};
}
/** Phase and full await duration, including subprocess creation, without arguments, output or private paths. */
var PrivateFilePermissionError = class extends Error {
	stage;
	elapsedMs;
	code;
	signal;
	killed;
	constructor(stage, elapsedMs, error) {
		const details = commandFailureDetails(error);
		const fields = [
			...details.code === void 0 ? [] : [`code=${String(details.code)}`],
			...details.signal === void 0 ? [] : [`signal=${String(details.signal)}`],
			...details.killed === void 0 ? [] : [`killed=${String(details.killed)}`]
		];
		const summary = `Windows private-file ${stage} failed after ${String(elapsedMs)} ms${fields.length === 0 ? "" : ` (${fields.join(", ")})`}`;
		const cause = Object.assign(/* @__PURE__ */ new Error("Windows permission operation failed"), details);
		super(summary, { cause });
		this.stage = stage;
		this.elapsedMs = elapsedMs;
		this.name = "PrivateFilePermissionError";
		this.code = details.code;
		this.signal = details.signal;
		this.killed = details.killed;
	}
};
async function permissionOperation(stage, operation) {
	const started = performance$1.now();
	try {
		return await operation();
	} catch (error) {
		throw new PrivateFilePermissionError(stage, Math.max(0, Math.round(performance$1.now() - started)), error);
	}
}
function windowsSystemTool(name) {
	const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
	if (systemRoot === void 0 || !win32.isAbsolute(systemRoot)) throw Object.assign(/* @__PURE__ */ new Error("Windows system root is unavailable"), { code: "WINDOWS_SYSTEM_ROOT_UNAVAILABLE" });
	return win32.join(systemRoot, "System32", name);
}
async function currentWindowsUserSid() {
	userSidTask ??= permissionOperation("sid-query", async () => {
		const { stdout } = await execFileText(windowsSystemTool("whoami.exe"), [
			"/user",
			"/fo",
			"csv",
			"/nh"
		], {
			encoding: "utf8",
			windowsHide: true,
			timeout: 1e4
		});
		const match = /,"(S-\d(?:-\d+)+)"\s*$/u.exec(stdout.trim());
		if (match?.[1] === void 0) throw Object.assign(/* @__PURE__ */ new Error("unable to resolve the current Windows user SID"), { code: "WINDOWS_USER_SID_INVALID" });
		return match[1];
	}).catch((error) => {
		userSidTask = void 0;
		throw error;
	});
	return userSidTask;
}
/** Restrict a sensitive regular file to the current user and Windows administrators; reject Windows permission failures with redacted phase and duration. */
async function restrictPrivateFile(file, mode = 384) {
	await chmod(file, mode);
	if (process.platform !== "win32") return;
	const userSid = await currentWindowsUserSid();
	await permissionOperation("acl-apply", () => execFileText(windowsSystemTool("icacls.exe"), [
		file,
		"/inheritance:r",
		"/grant:r",
		`*${userSid}:(F)`,
		"*S-1-5-18:(F)",
		"*S-1-5-32-544:(F)",
		"/remove:g",
		"*S-1-1-0",
		"*S-1-5-11",
		"*S-1-5-32-545"
	], {
		encoding: "utf8",
		windowsHide: true,
		timeout: 1e4
	}));
}
//#endregion
//#region src/client-module-preferences.ts
const MAX_RECORD_BYTES = 1048576;
/** Validate untrusted JSON selections; graph membership is checked by the Gateway. */
function parseExcludedClientModules(value) {
	if (!Array.isArray(value) || value.some((id) => typeof id !== "string" || id.length === 0 || id.trim() !== id || /[\u0000-\u001f\u007f]/u.test(id))) throw new Error("excluded_client_modules_invalid");
	const ids = value;
	if (new Set(ids).size !== ids.length) throw new Error("excluded_client_modules_invalid");
	return Object.freeze([...ids]);
}
function deviceKey(deviceId) {
	if (!/^[a-f\d]{32}$/u.test(deviceId)) throw new Error("client_module_device_invalid");
}
function parseRecord(value) {
	if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("client_module_preferences_invalid");
	const record = value;
	if (record.version !== 1 || record.devices === null || typeof record.devices !== "object" || Array.isArray(record.devices) || Object.keys(record).some((key) => ![
		"version",
		"computer",
		"devices"
	].includes(key))) throw new Error("client_module_preferences_invalid");
	const devices = {};
	for (const [id, excluded] of Object.entries(record.devices)) {
		deviceKey(id);
		devices[id] = parseExcludedClientModules(excluded);
	}
	return Object.freeze({
		version: 1,
		devices: Object.freeze(devices),
		...record.computer === void 0 ? {} : { computer: parseExcludedClientModules(record.computer) }
	});
}
/** Atomic, serialized preferences shared by the LAN and remote Gateway instances. */
var ClientModulePreferenceStore = class {
	file;
	defaults;
	value = Object.freeze({
		version: 1,
		devices: Object.freeze({})
	});
	initialization;
	queue = Promise.resolve();
	constructor(file, defaults) {
		this.file = file;
		if (!isAbsolute(file)) throw new Error("client module preference path must be absolute");
		this.defaults = parseExcludedClientModules(defaults);
	}
	/** Read existing state once. Missing state is not written during initialization. */
	initialize() {
		this.initialization ??= this.load();
		return this.initialization;
	}
	async load() {
		let information;
		try {
			information = await lstat(this.file);
		} catch (error) {
			if (error.code === "ENOENT") return;
			throw error;
		}
		if (!information.isFile() || information.isSymbolicLink() || information.size > MAX_RECORD_BYTES) throw new Error("client module preferences must be a regular file no larger than 1 MiB");
		this.value = parseRecord(JSON.parse(await readFile(this.file, "utf8")));
	}
	selection(deviceId) {
		if (deviceId !== void 0) deviceKey(deviceId);
		const computer = this.value.computer ?? this.defaults;
		const device = deviceId === void 0 ? void 0 : this.value.devices[deviceId];
		return Object.freeze({
			excludedClientModules: device ?? computer,
			defaultExcludedClientModules: computer,
			source: device !== void 0 ? "device" : this.value.computer !== void 0 ? "computer" : "plugin"
		});
	}
	exclusive(action) {
		const operation = this.queue.then(action);
		this.queue = operation.then(() => void 0, () => void 0);
		return operation;
	}
	/** Resolve one device override, otherwise the computer or plugin default. */
	async read(deviceId) {
		await this.initialize();
		return this.exclusive(async () => this.selection(deviceId));
	}
	/** Revalidate against the current boot manifest inside the serialized mutation. */
	async configure(excluded, deviceId, validate) {
		const ids = parseExcludedClientModules(excluded);
		if (deviceId !== void 0) deviceKey(deviceId);
		await this.initialize();
		return this.exclusive(async () => {
			await validate(ids);
			const next = deviceId === void 0 ? {
				...this.value,
				computer: ids
			} : {
				...this.value,
				devices: {
					...this.value.devices,
					[deviceId]: ids
				}
			};
			await this.save(next);
			return this.selection(deviceId);
		});
	}
	/** Remove only the selected override; retain all other device selections. */
	async reset(deviceId, validate) {
		if (deviceId !== void 0) deviceKey(deviceId);
		await this.initialize();
		return this.exclusive(async () => {
			const devices = { ...this.value.devices };
			if (deviceId !== void 0) delete devices[deviceId];
			const next = {
				version: 1,
				devices,
				...deviceId === void 0 || this.value.computer === void 0 ? {} : { computer: this.value.computer }
			};
			await validate(deviceId === void 0 ? this.defaults : this.value.computer ?? this.defaults);
			await this.save(next);
			return this.selection(deviceId);
		});
	}
	/** Remove exactly the revoked device's record without evaluating its obsolete graph. */
	removeDevice(deviceId) {
		return this.removeDevices([deviceId]);
	}
	/** Remove an explicit set of revoked identities, not every record in the shared store. */
	async removeDevices(deviceIds) {
		for (const deviceId of deviceIds) deviceKey(deviceId);
		await this.initialize();
		await this.exclusive(async () => {
			if (!deviceIds.some((id) => this.value.devices[id] !== void 0)) return;
			const devices = { ...this.value.devices };
			for (const deviceId of deviceIds) delete devices[deviceId];
			await this.save({
				...this.value,
				devices
			});
		});
	}
	async save(record) {
		const valid = parseRecord(record);
		const body = `${JSON.stringify(valid)}\n`;
		if (Buffer.byteLength(body) > MAX_RECORD_BYTES) throw new Error("client_module_preferences_limit");
		const directory = dirname(this.file);
		if (await mkdir(directory, {
			recursive: true,
			mode: 448
		}) !== void 0) await restrictPrivateFile(directory, 448);
		try {
			const existing = await lstat(this.file);
			if (!existing.isFile() || existing.isSymbolicLink()) throw new Error("client module preference target must be a regular file");
		} catch (error) {
			if (error.code !== "ENOENT") throw error;
		}
		const temporary = join(directory, `.${basename(this.file)}.${randomBytes(12).toString("hex")}.tmp`);
		try {
			await writeFile(temporary, body, {
				encoding: "utf8",
				flag: "wx",
				mode: 384
			});
			await restrictPrivateFile(temporary);
			await rename(temporary, this.file);
			this.value = valid;
		} catch (error) {
			try {
				await rm(temporary, { force: true });
			} catch (cleanupError) {
				throw new AggregateError([error, cleanupError], "client module preference write and temporary cleanup failed");
			}
			throw error;
		}
	}
};
//#endregion
//#region src/control.ts
/** Keeps one runtime aligned with a changing network selection. */
var FollowingMobileAccessRuntime = class {
	select;
	onRefreshError;
	runtime;
	key;
	queue = Promise.resolve();
	closed = false;
	timer;
	constructor(select, onRefreshError) {
		this.select = select;
		this.onRefreshError = onRefreshError;
	}
	/** Start the current selection and optionally poll for later changes. */
	async initialize(refreshIntervalMs) {
		await this.refresh();
		if (refreshIntervalMs === void 0) return;
		this.beginPolling(refreshIntervalMs);
	}
	/**
	* Arm the refresh poller without requiring an initial selection.
	* Boot-degraded path: the first selection already failed (e.g. the saved
	* LAN is down), but later refreshes must still get their chance so a
	* returning network recovers without a restart. Failures keep flowing to
	* onRefreshError; close() stays the single teardown.
	*/
	beginPolling(refreshIntervalMs) {
		if (this.timer !== void 0) return;
		this.timer = setInterval(() => {
			this.refresh().catch(this.onRefreshError);
		}, refreshIntervalMs);
		this.timer.unref();
	}
	/** Reconcile the active runtime with the latest selection. */
	refresh() {
		return this.enqueue(async () => {
			if (this.closed) return;
			const selection = await this.select();
			if (this.closed || this.runtime !== void 0 && this.key === selection.key) return;
			const previous = this.runtime;
			this.runtime = void 0;
			this.key = void 0;
			if (previous !== void 0) await previous.close();
			this.runtime = await selection.start();
			this.key = selection.key;
		});
	}
	/** Stop polling and close the most recently selected runtime. */
	close() {
		if (this.closed) return this.queue;
		this.closed = true;
		if (this.timer !== void 0) clearInterval(this.timer);
		return this.enqueue(async () => {
			const runtime = this.runtime;
			this.runtime = void 0;
			this.key = void 0;
			if (runtime !== void 0) await runtime.close();
		});
	}
	enqueue(operation) {
		const run = this.queue.then(operation, operation);
		this.queue = run.then(() => {}, () => {});
		return run;
	}
};
/** Validate control state loaded across the filesystem boundary. */
function parseMobileAccessControlState(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("mobile-access control state must be an object");
	const record = value;
	if (record.version !== 1 || typeof record.enabled !== "boolean" || Reflect.ownKeys(record).some((key) => key !== "version" && key !== "enabled")) throw new Error("mobile-access control state has an unsupported format");
	return Object.freeze({
		version: 1,
		enabled: record.enabled
	});
}
/** Atomic JSON store whose absent-file state comes from the installation-time default. */
var JsonMobileAccessControlStore = class {
	file;
	initiallyEnabled;
	constructor(file, initiallyEnabled) {
		this.file = file;
		this.initiallyEnabled = initiallyEnabled;
	}
	/** Disable an existing preference, returning the state only after private-file preparation completes. */
	async disableIfPresent() {
		const disabled = Object.freeze({
			version: 1,
			enabled: false
		});
		try {
			await lstat(this.file);
		} catch (error) {
			if (error.code === "ENOENT") {
				if (this.initiallyEnabled) await this.save(disabled);
				return disabled;
			}
			throw error;
		}
		await this.save(disabled);
		return disabled;
	}
	async load() {
		let stat;
		try {
			stat = await lstat(this.file);
		} catch (error) {
			if (error.code === "ENOENT") return Object.freeze({
				version: 1,
				enabled: this.initiallyEnabled
			});
			throw error;
		}
		if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) throw new Error("mobile-access control state must be a regular file no larger than 4 KiB");
		await restrictPrivateFile(this.file);
		let parsed;
		try {
			parsed = JSON.parse(await readFile(this.file, "utf8"));
		} catch (error) {
			throw new Error("mobile-access control state is not valid JSON", { cause: error });
		}
		return parseMobileAccessControlState(parsed);
	}
	async save(state) {
		const validated = parseMobileAccessControlState(state);
		const directory = dirname(this.file);
		await mkdir(directory, {
			recursive: true,
			mode: 448
		});
		try {
			const current = await lstat(this.file);
			if (!current.isFile() || current.isSymbolicLink()) throw new Error("mobile-access control state target must remain a regular file");
		} catch (error) {
			if (error.code !== "ENOENT") throw error;
		}
		const temporary = join(directory, `.${basename(this.file)}.${randomBytes(12).toString("hex")}.tmp`);
		try {
			await writeFile(temporary, `${JSON.stringify(validated)}\n`, {
				encoding: "utf8",
				flag: "wx",
				mode: 384
			});
			await restrictPrivateFile(temporary);
			await rename(temporary, this.file);
		} catch (error) {
			try {
				await rm(temporary, { force: true });
			} catch (cleanupError) {
				throw new AggregateError([error, cleanupError], "control state write and temporary cleanup both failed");
			}
			throw error;
		}
	}
};
/** Serialized persistent lifecycle for the gateway behind the always-loaded Cordis entry. */
var MobileAccessGatewayController = class {
	store;
	startRuntime;
	runtime;
	initialized = false;
	closing = false;
	queue = Promise.resolve();
	closeTask;
	constructor(store, startRuntime) {
		this.store = store;
		this.startRuntime = startRuntime;
	}
	/** Load the durable preference and start the first runtime when enabled. */
	initialize() {
		return this.enqueue(async () => {
			if (this.initialized) throw new Error("mobile-access control is already initialized");
			if (this.closing) throw new Error("mobile-access control is closing");
			if ((await this.store.load()).enabled) this.runtime = await this.startRuntime();
			this.initialized = true;
		});
	}
	/** Return the committed in-process runtime state. */
	isRunning() {
		return this.runtime !== void 0;
	}
	/** Start or stop the runtime and persist only a successfully committed transition. */
	setRunning(running) {
		if (this.closing) return Promise.reject(/* @__PURE__ */ new Error("mobile-access control is closing"));
		return this.enqueue(async () => {
			if (!this.initialized) throw new Error("mobile-access control is not initialized");
			if (this.isRunning() === running) return;
			if (running) await this.enable();
			else await this.disable();
		});
	}
	/** Stop the runtime after earlier transitions without changing the restart preference. */
	close() {
		if (this.closeTask !== void 0) return this.closeTask;
		this.closing = true;
		this.closeTask = this.enqueue(async () => {
			const runtime = this.runtime;
			if (runtime === void 0) return;
			await runtime.close();
			this.runtime = void 0;
		});
		return this.closeTask;
	}
	async enable() {
		const candidate = await this.startRuntime();
		try {
			await this.store.save({
				version: 1,
				enabled: true
			});
		} catch (error) {
			try {
				await candidate.close();
			} catch (rollbackError) {
				throw new AggregateError([error, rollbackError], "enabling mobile access failed and runtime rollback also failed");
			}
			throw error;
		}
		this.runtime = candidate;
	}
	async disable() {
		const previous = this.runtime;
		if (previous === void 0) return;
		await previous.close();
		try {
			await this.store.save({
				version: 1,
				enabled: false
			});
		} catch (error) {
			try {
				this.runtime = await this.startRuntime();
			} catch (rollbackError) {
				this.runtime = void 0;
				throw new AggregateError([error, rollbackError], "disabling mobile access failed and runtime rollback also failed");
			}
			throw error;
		}
		this.runtime = void 0;
	}
	enqueue(operation) {
		const run = this.queue.then(operation, operation);
		this.queue = run.then(() => {}, () => {});
		return run;
	}
};
//#endregion
//#region src/qr-style.ts
/** Ink placeholder replaced by the desktop panel with its light theme colour. */
const QR_INK = "#eef7f0";
const MARGIN = 1;
function roundedRect(x, y, w, h, r) {
	const radius = Math.min(r, w / 2, h / 2);
	return [
		`M${x + radius} ${y}`,
		`H${x + w - radius}`,
		`A${radius} ${radius} 0 0 1 ${x + w} ${y + radius}`,
		`V${y + h - radius}`,
		`A${radius} ${radius} 0 0 1 ${x + w - radius} ${y + h}`,
		`H${x + radius}`,
		`A${radius} ${radius} 0 0 1 ${x} ${y + h - radius}`,
		`V${y + radius}`,
		`A${radius} ${radius} 0 0 1 ${x + radius} ${y}`,
		"Z"
	].join("");
}
function bevelRect(x, y, w, h, bevel) {
	const b = Math.min(bevel, w / 2, h / 2);
	return `M${x + b} ${y}H${x + w - b}L${x + w} ${y + b}V${y + h - b}L${x + w - b} ${y + h}H${x + b}L${x} ${y + h - b}V${y + b}Z`;
}
function finderRing(x, y, style) {
	if (style === "plain") return `${`M${x} ${y}h7v7h-7z`}${`M${x + 1} ${y + 1}v5h5v-5z`}`;
	if (style === "anime") return `${roundedRect(x, y, 7, 7, 2.2)}${roundedRect(x + 1, y + 1, 5, 5, 1.5)}`;
	return `${bevelRect(x, y, 7, 7, 1.4)}${bevelRect(x + 1, y + 1, 5, 5, 1)}`;
}
function finderCenter(x, y, style) {
	if (style === "anime") return `<circle cx="${x + 3.5}" cy="${y + 3.5}" r="1.5"/>`;
	if (style === "manga") return `<path d="M${x + 3.5} ${y + 2}L${x + 5} ${y + 3.5}L${x + 3.5} ${y + 5}L${x + 2} ${y + 3.5}Z"/>`;
	return `<rect x="${x + 2}" y="${y + 2}" width="3" height="3"/>`;
}
function dataModule(x, y, style) {
	if (style === "anime") return `<circle cx="${x + .5}" cy="${y + .5}" r="0.46"/>`;
	if (style === "manga") return `<path d="M${x + .5} ${y}L${x + 1} ${y + .5}L${x + .5} ${y + 1}L${x} ${y + .5}Z"/>`;
	return `<rect x="${x}" y="${y}" width="1" height="1"/>`;
}
function insideFinder(row, col, size) {
	return row < 7 && col < 7 || row < 7 && col >= size - 7 || row >= size - 7 && col < 7;
}
/**
* Render a QR in one of three deliberately different visual languages.
*
* The light modules are always omitted so the code floats on the panel with a
* genuinely transparent background. Finder patterns keep the 1:1:3:1:1 ratio;
* only their outline is rounded/bevelled, which keeps camera detection stable.
*/
function renderStyledQrSvg(text, style) {
	const qr = QRCode.create(text, { errorCorrectionLevel: "M" });
	const size = qr.modules.size;
	const modules = [];
	const finders = [];
	const offset = MARGIN;
	for (let row = 0; row < size; row += 1) for (let col = 0; col < size; col += 1) {
		if (qr.modules.get(row, col) !== 1) continue;
		const x = offset + col;
		const y = offset + row;
		if (insideFinder(row, col, size)) {
			if (row === 0 && col === 0 || row === 0 && col === size - 7 || row === size - 7 && col === 0) {
				finders.push(`<path fill-rule="evenodd" d="${finderRing(x, y, style)}"/>`);
				finders.push(finderCenter(x, y, style));
			}
			continue;
		}
		modules.push(dataModule(x, y, style));
	}
	const dimension = size + 2;
	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dimension} ${dimension}" shape-rendering="geometricPrecision"><g fill="${QR_INK}">${modules.join("")}${finders.join("")}</g></svg>`;
}
function styledQrVariants(text) {
	return {
		plain: renderStyledQrSvg(text, "plain"),
		anime: renderStyledQrSvg(text, "anime"),
		manga: renderStyledQrSvg(text, "manga")
	};
}
const DESKTOP_ADMIN_MARKER = "dsh-app://app";
function unwrapBrackets(hostname) {
	return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}
function parseIpv4(hostname) {
	const parts = hostname.split(".");
	if (parts.length !== 4) return void 0;
	const octets = [];
	for (const part of parts) {
		if (!/^(?:0|[1-9]\d{0,2})$/u.test(part)) return void 0;
		const value = Number(part);
		if (value > 255) return void 0;
		octets.push(value);
	}
	return octets;
}
function isLoopbackIpv4(octets) {
	return octets[0] === 127;
}
function isPrivateIpv4(octets) {
	return octets[0] === 10 || octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31 || octets[0] === 192 && octets[1] === 168;
}
function isLinkLocalIpv4(octets) {
	return octets[0] === 169 && octets[1] === 254;
}
/**
* Hostnames that may appear on the DSH desktop admin surface.
* Loopback, RFC1918, and IPv4 link-local are accepted. Public IPs,
* CGNAT, and arbitrary DNS names stay rejected so DNS rebinding
* cannot reach `/api/mobile-access`.
*/
function isLocalAdminHostname(hostname) {
	const host = unwrapBrackets(hostname).trim().toLowerCase();
	if (host === "localhost" || host === "::1") return true;
	const octets = parseIpv4(host);
	if (octets === void 0) return false;
	return isLoopbackIpv4(octets) || isPrivateIpv4(octets) || isLinkLocalIpv4(octets);
}
//#endregion
//#region src/http-security.ts
const DEVICE_COOKIE = "dsh_ma_device";
const SESSION_COOKIE = "dsh_ma_session";
const CSRF_COOKIE = "dsh_ma_csrf";
const CSRF_HEADER = "x-yuyuan-mobile-csrf";
const LOCAL_ADMIN_PREFIX = "/api/mobile-access";
const AUTH_PREFIX = "/mobile-access";
const WS_PATHS = /* @__PURE__ */ new Set([
	"/api",
	"/api/events.mux",
	"/api/events.host",
	"/api/remote.mux",
	"/sidebar/ws/terminal"
]);
/** Terse request failure safe to expose without internal diagnostics. */
var HttpError = class extends Error {
	status;
	code;
	constructor(status, code) {
		super(code);
		this.status = status;
		this.code = code;
		this.name = "HttpError";
	}
};
/** Parse only origin-form request targets and reject ambiguous slash encodings. */
function parseRequestTarget(raw) {
	if (raw === void 0 || !raw.startsWith("/") || raw.startsWith("//") || raw.includes("\\") || /[\u0000-\u001f\u007f]/u.test(raw)) throw new HttpError(400, "bad_request");
	let parsed;
	let decodedPathname;
	try {
		parsed = new URL(raw, "http://gateway.invalid");
		decodedPathname = decodeURIComponent(parsed.pathname);
	} catch {
		throw new HttpError(400, "bad_request");
	}
	if (decodedPathname.includes("\\") || decodedPathname.startsWith("//") || /[\u0000-\u001f\u007f]/u.test(decodedPathname)) throw new HttpError(400, "bad_request");
	return Object.freeze({
		raw,
		pathname: parsed.pathname,
		decodedPathname,
		search: parsed.search
	});
}
/**
* The frame sources a proxied GUI document may embed: its own routes, blob:
* (the PDF viewer's object URL) and external http(s) pages (the sidebar
* browser tab). The framed document runs in the tab's existing sandbox
* (opaque origin, no same-origin privileges), so this does not hand the
* embedded page anything it did not already have.
*/
const PROXIED_FRAME_SRC = "frame-src 'self' blob: https: http:";
/**
* Set the gateway browser protections and non-cacheability.
* @param response - the response to decorate.
* @param tls - whether the connection is TLS (adds HSTS).
* @param framing - the framing policy; defaults to the strict gateway one, so
*   every existing call site keeps refusing to be framed. Only the two PROXIED
*   forwarders pass `'proxied'`.
*/
function setSecurityHeaders(response, tls, framing = "gateway") {
	const proxied = framing === "proxied";
	response.setHeader("Cache-Control", "no-store");
	response.setHeader("Content-Security-Policy", [
		"default-src 'self'",
		"base-uri 'none'",
		"object-src 'none'",
		proxied ? "frame-ancestors 'self'" : "frame-ancestors 'none'",
		"form-action 'self'",
		"script-src 'self' 'unsafe-inline' 'unsafe-eval'",
		"style-src 'self' 'unsafe-inline'",
		"img-src 'self' data: blob:",
		"font-src 'self' data:",
		"connect-src 'self'",
		"worker-src 'self' blob:",
		...proxied ? [PROXIED_FRAME_SRC] : []
	].join("; "));
	const microphone = proxied ? "microphone=(self)" : "microphone=()";
	response.setHeader("Permissions-Policy", `camera=(), ${microphone}, geolocation=(), payment=(), usb=()`);
	response.setHeader("Referrer-Policy", "no-referrer");
	response.setHeader("X-Content-Type-Options", "nosniff");
	response.setHeader("X-Frame-Options", proxied ? "SAMEORIGIN" : "DENY");
	response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
	if (tls) response.setHeader("Strict-Transport-Security", "max-age=31536000");
}
/** Send a bounded JSON response without reflecting request or upstream data. */
function sendJson(response, status, value, tls) {
	if (response.headersSent || response.destroyed) return;
	setSecurityHeaders(response, tls);
	const body = `${JSON.stringify(value)}\n`;
	response.writeHead(status, {
		"Content-Type": "application/json; charset=utf-8",
		"Content-Length": Buffer.byteLength(body)
	});
	response.end(body);
}
/** Send a generic failure containing only a stable category. */
function sendFailure(response, status, code, tls) {
	sendJson(response, status, { error: code }, tls);
}
/** Read and parse one bounded JSON object. */
async function readJsonObject(request, maximumBytes) {
	if (request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") throw new HttpError(415, "unsupported_media_type");
	const declared = request.headers["content-length"];
	if (declared !== void 0) {
		if (!/^\d+$/u.test(declared) || Number(declared) > maximumBytes) throw new HttpError(413, "payload_too_large");
	}
	const chunks = [];
	let total = 0;
	for await (const chunk of request) {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		total += buffer.length;
		if (total > maximumBytes) throw new HttpError(413, "payload_too_large");
		chunks.push(buffer);
	}
	let parsed;
	try {
		parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
	} catch {
		throw new HttpError(400, "bad_request");
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new HttpError(400, "bad_request");
	return parsed;
}
/** Serialize a host-only Cookie with no Domain attribute. */
function cookie(name, value, options) {
	const parts = [
		`${name}=${value}`,
		`Path=${options.path}`,
		`Max-Age=${String(Math.max(0, Math.floor(options.maxAgeSeconds)))}`,
		"SameSite=Strict",
		"Priority=High"
	];
	if (options.tls) parts.push("Secure");
	if (options.httpOnly) parts.push("HttpOnly");
	return parts.join("; ");
}
/** Enforce direct CIDR, exact Host, and browser same-origin facts. */
function assertExternalTrust(request, policy, requireOrigin) {
	if (!addressAllowed(request.socket.remoteAddress, policy.cidrs) || !policy.acceptsHost(request.headers.host)) throw new HttpError(403, "forbidden");
	const origin = request.headers.origin;
	if (origin !== void 0 && !policy.acceptsOrigin(origin)) throw new HttpError(403, "forbidden");
	const site = request.headers["sec-fetch-site"];
	if (site !== void 0 && site !== "same-origin" && site !== "same-site" && site !== "cross-site" && site !== "none") throw new HttpError(403, "forbidden");
	if (requireOrigin && !policy.acceptsOrigin(origin)) throw new HttpError(403, "forbidden");
}
function localAuthority(header) {
	if (header === void 0 || /[/?#@\\]/u.test(header)) return void 0;
	try {
		const url = new URL(`http://${header}`);
		if (url.pathname !== "/" || url.username !== "" || url.password !== "") return void 0;
		return {
			hostname: url.hostname,
			authority: url.host.toLowerCase()
		};
	} catch {
		return;
	}
}
/** Protect the inner management route from non-loopback and DNS-rebinding callers. */
function assertLocalAdminTrust(request, requireBrowserOrigin, authenticateDesktop = () => false) {
	if (request.socket.remoteAddress === void 0 || !isLoopbackAddress(request.socket.remoteAddress)) throw new HttpError(403, "forbidden");
	const host = localAuthority(request.headers.host);
	if (host === void 0 || !isLocalAdminHostname(host.hostname)) throw new HttpError(403, "forbidden");
	const site = request.headers["sec-fetch-site"];
	if (site !== void 0 && site !== "same-origin" && site !== "none") throw new HttpError(403, "forbidden");
	const origin = request.headers.origin;
	const desktopOrigin = origin === DESKTOP_ADMIN_MARKER;
	let desktopVerified = false;
	if (desktopOrigin) {
		desktopVerified = authenticateDesktop();
		if (!desktopVerified) throw new HttpError(403, "forbidden");
	} else if (origin !== void 0) try {
		const parsed = new URL(origin);
		if (parsed.host.toLowerCase() !== host.authority || parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new HttpError(403, "forbidden");
	} catch (error) {
		if (error instanceof HttpError) throw error;
		throw new HttpError(403, "forbidden");
	}
	const desktopForward = site === void 0 && request.headers["x-dsh-mobile-desktop-admin"] === "dsh-app://app";
	if (requireBrowserOrigin && !desktopVerified && origin === void 0 && !(desktopForward && authenticateDesktop())) throw new HttpError(403, "forbidden");
	if (requireBrowserOrigin && !desktopVerified && site !== void 0 && site !== "same-origin") throw new HttpError(403, "forbidden");
}
//#endregion
//#region src/browser-auth-cookies.ts
const HOST_SESSION_COOKIE = "__Host-dsh_ma_session";
const HOST_CSRF_COOKIE = "__Host-dsh_ma_csrf";
/** Non-secret browser identity; the persistent device credential keeps its narrow renewal path. */
const HOST_DEVICE_COOKIE = "__Host-dsh_ma_device_id";
const AUTH_COOKIE_NAMES = /* @__PURE__ */ new Set([
	SESSION_COOKIE,
	DEVICE_COOKIE,
	CSRF_COOKIE,
	HOST_SESSION_COOKIE,
	HOST_CSRF_COOKIE,
	HOST_DEVICE_COOKIE
]);
/** Read only gateway authentication cookies, retaining distinct values from different scopes. */
function browserAuthCookies(header) {
	if (header === void 0) return /* @__PURE__ */ new Map();
	if (header.length > 8192) throw new HttpError(401, "authentication_failed");
	const cookies = /* @__PURE__ */ new Map();
	for (const part of header.split(";")) {
		const equals = part.indexOf("=");
		if (equals <= 0) continue;
		const name = part.slice(0, equals).trim();
		if (!AUTH_COOKIE_NAMES.has(name)) continue;
		const values = cookies.get(name) ?? [];
		cookies.set(name, values);
		const value = part.slice(equals + 1).trim();
		if (!/^[\w\-.~+/=]{1,512}$/u.test(value) || values.includes(value)) continue;
		values.push(value);
	}
	return cookies;
}
/** Select exactly one authenticated value; never let cookie order choose between valid identities. */
function authenticatedCookie(values, authenticate, accepts = () => true) {
	let selected;
	for (const value of values) {
		let result;
		try {
			result = authenticate(value);
		} catch (error) {
			if (error instanceof AccessError && error.status === 401) continue;
			throw error;
		}
		if (!accepts(result)) continue;
		if (selected !== void 0) throw new HttpError(401, "authentication_failed");
		selected = {
			value,
			result
		};
	}
	if (selected === void 0) throw new HttpError(401, "authentication_failed");
	return selected;
}
//#endregion
//#region src/auth-failure-log.ts
const LOG_INTERVAL_MS$1 = 3e4;
const MAX_LOGGED_ORIGIN_LENGTH = 512;
function requestPathCategory(path) {
	switch (path) {
		case "/":
		case "/index.html":
		case "/api/session/prompt":
		case "/api/events.mux":
		case "/api/events.host":
		case "/api/remote.mux":
		case "/mobile-access/compat.js":
		case "/mobile-access/mobile-layout.js":
		case "/mobile-access/custom.js":
		case "/mobile-access/custom.css":
		case "/mobile-access/client-modules":
		case "/mobile-access/events": return path;
		default:
			if (path.startsWith("/api/")) return "/api/*";
			if (path.startsWith("/mobile-access/extensions/")) return "/mobile-access/extensions/*";
			if (path.startsWith("/mobile-access/")) return "/mobile-access/*";
			return "/*";
	}
}
function requestMethod(method) {
	switch (method) {
		case "GET":
		case "HEAD":
		case "POST":
		case "PUT":
		case "PATCH":
		case "DELETE":
		case "OPTIONS": return method;
		default: return "OTHER";
	}
}
function requestEntry(kind, status, request, path, canonicalOrigin, authorization) {
	let sessionCookie = false;
	let csrfCookies = 0;
	for (const cookie of (request.headers.cookie ?? "").split(";")) {
		const equals = cookie.indexOf("=");
		if (equals < 0) continue;
		const name = cookie.slice(0, equals).trim();
		if (name === "dsh_ma_session" || name === "__Host-dsh_ma_session") sessionCookie = true;
		if (name === "dsh_ma_csrf" || name === "__Host-dsh_ma_csrf") csrfCookies += 1;
	}
	const site = request.headers["sec-fetch-site"];
	return {
		kind,
		status,
		method: requestMethod(request.method),
		path: requestPathCategory(path),
		sessionCookie,
		csrfHeader: request.headers[CSRF_HEADER] !== void 0,
		csrfCookies,
		...canonicalOrigin === void 0 || canonicalOrigin.length > MAX_LOGGED_ORIGIN_LENGTH ? {} : { origin: canonicalOrigin },
		...site === "same-origin" || site === "same-site" || site === "cross-site" || site === "none" ? { site } : {},
		...authorization === void 0 ? {} : { device: authorization.deviceId.slice(0, 8) }
	};
}
/**
* Gateway-owned diagnostic sampling with two fixed slots and no timer or attacker-selected key.
* Each kind records immediately, then at most once per 30 seconds. Suppressed counts accompany
* its next recorded request; no credential, request body, arbitrary path or query is retained.
* The caller supplies the Origin already normalized by its successful request-trust check.
*/
var AuthFailureRecorder = class {
	observe;
	now;
	reportObserverFailure;
	windows = {
		authorize: {
			nextLogAt: 0,
			suppressed: 0
		},
		csrf: {
			nextLogAt: 0,
			suppressed: 0
		}
	};
	observerFailureReported = false;
	constructor(observe, now = () => performance.now(), reportObserverFailure = () => {
		process.emitWarning("Mobile access authentication diagnostics could not be recorded", { code: "DSH_MOBILE_AUTH_LOG_FAILED" });
	}) {
		this.observe = observe;
		this.now = now;
		this.reportObserverFailure = reportObserverFailure;
	}
	/** Record a trusted-request rejection without changing its authentication result or retrying it. */
	record(kind, status, request, path, canonicalOrigin, authorization) {
		if (this.observe === void 0) return;
		const now = this.now();
		const window = this.windows[kind];
		if (now < window.nextLogAt) {
			window.suppressed = Math.min(Number.MAX_SAFE_INTEGER, window.suppressed + 1);
			return;
		}
		const suppressed = window.suppressed;
		window.nextLogAt = now + LOG_INTERVAL_MS$1;
		window.suppressed = 0;
		try {
			this.observe({
				...requestEntry(kind, status, request, path, canonicalOrigin, authorization),
				...suppressed === 0 ? {} : { suppressed }
			});
		} catch (observerError) {
			if (this.observerFailureReported) return;
			this.observerFailureReported = true;
			try {
				this.reportObserverFailure();
			} catch (reporterError) {}
		}
	}
};
//#endregion
//#region src/http-failure-log.ts
function safeParserCode(code) {
	switch (code) {
		case "ERR_HTTP_REQUEST_TIMEOUT":
		case "HPE_HEADER_OVERFLOW":
		case "HPE_INVALID_CHUNK_SIZE":
		case "HPE_INVALID_CONTENT_LENGTH":
		case "HPE_INVALID_EOF_STATE":
		case "HPE_INVALID_HEADER_TOKEN":
		case "HPE_INVALID_TRANSFER_ENCODING":
		case "HPE_UNEXPECTED_CONTENT_LENGTH":
		case "HPE_INVALID_METHOD":
		case "HPE_INVALID_URL":
		case "HPE_INVALID_VERSION":
		case "HPE_INVALID_CONSTANT":
		case "ECONNRESET":
		case "EPIPE": return code;
		default: return "other";
	}
}
/**
* Classify Node's HTTP rejection without reflecting an unrecognized error code.
* @param nodeCode - The parser error's machine code, not its message or raw packet.
* @returns The fixed public HTTP status/category and allowlisted diagnostic code.
*/
function classifyHttpParserFailure(nodeCode) {
	const parserCode = safeParserCode(nodeCode);
	if (parserCode === "ERR_HTTP_REQUEST_TIMEOUT") return {
		status: 408,
		code: "request_timeout",
		parserCode
	};
	if (parserCode === "HPE_HEADER_OVERFLOW") return {
		status: 431,
		code: "headers_too_large",
		parserCode
	};
	return {
		status: 400,
		code: "bad_request",
		parserCode
	};
}
const LOG_INTERVAL_MS = 3e4;
/**
* Per-Gateway diagnostics with three fixed sampling slots and no timers or request-selected keys.
* Each kind records once immediately, then at most once per 30 seconds with suppressed counts.
* A sink failure cannot change a response, retry a write or expose the diagnostic sink's error.
*/
var HttpFailureRecorder = class {
	observe;
	now;
	reportObserverFailure;
	windows = {
		parser: {
			nextLogAt: 0,
			suppressed: 0
		},
		target: {
			nextLogAt: 0,
			suppressed: 0
		},
		upstream: {
			nextLogAt: 0,
			suppressed: 0
		}
	};
	observerFailureReported = false;
	constructor(observe, now = () => performance.now(), reportObserverFailure = () => {
		process.emitWarning("Mobile access HTTP diagnostics could not be recorded", { code: "DSH_MOBILE_HTTP_LOG_FAILED" });
	}) {
		this.observe = observe;
		this.now = now;
		this.reportObserverFailure = reportObserverFailure;
	}
	/** Classify an inbound parser rejection and sample only its fixed status and safe code. */
	recordParser(nodeCode) {
		const failure = classifyHttpParserFailure(nodeCode);
		this.record({
			kind: "parser",
			status: failure.status,
			code: failure.parserCode
		});
		return failure;
	}
	/** Sample an invalid request target without retaining its raw or decoded URL. */
	recordTarget() {
		this.record({
			kind: "target",
			status: 400,
			code: "bad_request"
		});
	}
	/** Sample only authenticated prompt rejections; the caller must authorize before forwarding. */
	recordUpstream(method, pathname, status) {
		if (method !== "POST" || pathname !== "/api/session/prompt" || !Number.isInteger(status) || status < 400 || status > 599) return;
		this.record({
			kind: "upstream",
			status,
			method: "POST",
			path: "/api/session/prompt"
		});
	}
	record(entry) {
		if (this.observe === void 0) return;
		const now = this.now();
		const window = this.windows[entry.kind];
		if (now < window.nextLogAt) {
			window.suppressed = Math.min(Number.MAX_SAFE_INTEGER, window.suppressed + 1);
			return;
		}
		const suppressed = window.suppressed;
		window.nextLogAt = now + LOG_INTERVAL_MS;
		window.suppressed = 0;
		try {
			this.observe({
				...entry,
				...suppressed === 0 ? {} : { suppressed }
			});
		} catch (observerError) {
			if (this.observerFailureReported) return;
			this.observerFailureReported = true;
			try {
				this.reportObserverFailure();
			} catch (reporterError) {}
		}
	}
};
const E2E_ALGORITHM = "X25519-HKDF-SHA256-AES-256-GCM-DOUBLE-RATCHET-V1";
const E2E_HEADER_SESSION = "x-dsh-e2e-session";
const E2E_HEADER_SEALED = "x-dsh-e2e-sealed";
const MAX_SESSIONS = 64;
const SESSION_TTL_MS = 9e5;
function createE2eKeyPair() {
	const pair = generateKeyPairSync("x25519");
	const jwk = pair.publicKey.export({ format: "jwk" });
	if (typeof jwk.x !== "string") throw new Error("x25519 public key export failed");
	return {
		privateKey: pair.privateKey,
		publicKey: pair.publicKey,
		publicRaw: Buffer.from(jwk.x, "base64url")
	};
}
function decodePublicKey(value) {
	if (!/^[A-Za-z0-9_-]{43}$/u.test(value)) throw new Error("invalid x25519 public key");
	const raw = Buffer.from(value, "base64url");
	if (raw.byteLength !== 32) throw new Error("invalid x25519 public key length");
	createPublicKey({
		key: {
			kty: "OKP",
			crv: "X25519",
			x: value
		},
		format: "jwk"
	});
	return raw;
}
function publicKeyString(key) {
	const jwk = key.export({ format: "jwk" });
	if (typeof jwk.x !== "string") throw new Error("x25519 public key export failed");
	return jwk.x;
}
function deriveSharedSecret(privateKey, peerRaw) {
	const peer = createPublicKey({
		key: {
			kty: "OKP",
			crv: "X25519",
			x: peerRaw.toString("base64url")
		},
		format: "jwk"
	});
	const secret = diffieHellman({
		privateKey,
		publicKey: peer
	});
	if (secret.byteLength !== 32) throw new Error("invalid x25519 shared secret");
	return secret;
}
function hkdf(ikm, salt, info, length = 64) {
	return Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from(info, "utf8"), length));
}
function hmac(key, label) {
	return createHmac("sha256", key).update(label).digest();
}
function aad(sessionId, direction, sequence, dhPublic) {
	return Buffer.from(`dsh-e2e|${String(1)}|${sessionId}|${direction}|${String(sequence)}|${dhPublic}`, "utf8");
}
function equal(a, b) {
	return a.byteLength === b.byteLength && timingSafeEqual(a, b);
}
/** One bidirectional double-ratchet state. Not safe for concurrent calls; the registry serializes. */
var DoubleRatchet = class {
	rootKey;
	sendChain;
	recvChain;
	sendCount = 0;
	recvCount = 0;
	sendSequence = 0;
	recvSequence = 0;
	self;
	remoteRaw;
	sessionId;
	sendDirection;
	recvDirection;
	constructor(sharedSecret, salt, sessionId, role, self, peerRaw) {
		const okm = hkdf(sharedSecret, salt, "dsh-e2e-root-v1", 96);
		this.rootKey = okm.subarray(0, 32);
		this.sendChain = role === "client" ? okm.subarray(32, 64) : okm.subarray(64, 96);
		this.recvChain = role === "client" ? okm.subarray(64, 96) : okm.subarray(32, 64);
		this.sessionId = sessionId;
		this.sendDirection = role === "client" ? "c2s" : "s2c";
		this.recvDirection = role === "client" ? "s2c" : "c2s";
		this.self = self;
		this.remoteRaw = peerRaw;
	}
	rotateForSend() {
		const next = createE2eKeyPair();
		const secret = deriveSharedSecret(next.privateKey, this.remoteRaw);
		const okm = hkdf(this.rootKey, secret, "dsh-e2e-dh-ratchet-v1", 64);
		this.rootKey = okm.subarray(0, 32);
		this.sendChain = okm.subarray(32, 64);
		this.self = next;
		this.sendCount = 0;
	}
	absorbRemote(dhPublic) {
		const nextRemote = decodePublicKey(dhPublic);
		if (equal(nextRemote, this.remoteRaw)) return;
		const secret = deriveSharedSecret(this.self.privateKey, nextRemote);
		const recv = hkdf(this.rootKey, secret, "dsh-e2e-dh-ratchet-v1", 64);
		this.rootKey = recv.subarray(0, 32);
		this.recvChain = recv.subarray(32, 64);
		this.remoteRaw = nextRemote;
		const nextSelf = createE2eKeyPair();
		const sendSecret = deriveSharedSecret(nextSelf.privateKey, this.remoteRaw);
		const send = hkdf(this.rootKey, sendSecret, "dsh-e2e-dh-ratchet-v1", 64);
		this.rootKey = send.subarray(0, 32);
		this.sendChain = send.subarray(32, 64);
		this.self = nextSelf;
		this.sendCount = 0;
	}
	seal(plaintext) {
		if (this.sendCount >= 32) this.rotateForSend();
		const sequence = this.sendSequence;
		const dhPublic = publicKeyString(this.self.publicKey);
		const messageKey = hmac(this.sendChain, "dsh-e2e-message-key-v1");
		this.sendChain = hmac(this.sendChain, "dsh-e2e-chain-next-v1");
		this.sendCount += 1;
		this.sendSequence += 1;
		const nonce = randomBytes(12);
		const cipher = createCipheriv("aes-256-gcm", messageKey, nonce, { authTagLength: 16 });
		cipher.setAAD(aad(this.sessionId, this.sendDirection, sequence, dhPublic));
		const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
		return Object.freeze({
			v: 1,
			sid: this.sessionId,
			dir: this.sendDirection,
			seq: sequence,
			dh: dhPublic,
			nonce: nonce.toString("base64url"),
			ct: ciphertext.toString("base64url"),
			tag: cipher.getAuthTag().toString("base64url")
		});
	}
	open(envelope) {
		if (envelope.v !== 1 || envelope.sid !== this.sessionId || envelope.dir !== this.recvDirection) throw new Error("e2e envelope binding mismatch");
		if (!Number.isSafeInteger(envelope.seq) || envelope.seq < 0) throw new Error("e2e sequence invalid");
		if (envelope.seq !== this.recvSequence) throw new Error("e2e replay or sequence gap");
		this.absorbRemote(envelope.dh);
		const messageKey = hmac(this.recvChain, "dsh-e2e-message-key-v1");
		this.recvChain = hmac(this.recvChain, "dsh-e2e-chain-next-v1");
		this.recvCount += 1;
		this.recvSequence += 1;
		let nonce;
		let ciphertext;
		let tag;
		try {
			nonce = Buffer.from(envelope.nonce, "base64url");
			ciphertext = Buffer.from(envelope.ct, "base64url");
			tag = Buffer.from(envelope.tag, "base64url");
		} catch {
			throw new Error("e2e envelope encoding invalid");
		}
		if (nonce.byteLength !== 12 || tag.byteLength !== 16 || ciphertext.byteLength > 8388608) throw new Error("e2e envelope size invalid");
		const decipher = createDecipheriv("aes-256-gcm", messageKey, nonce, { authTagLength: 16 });
		decipher.setAAD(aad(this.sessionId, this.recvDirection, envelope.seq, envelope.dh));
		decipher.setAuthTag(tag);
		try {
			return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
		} catch {
			throw new Error("e2e authentication failed");
		}
	}
};
function parseEnvelope(value) {
	if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("e2e envelope missing");
	const body = value;
	for (const key of [
		"v",
		"sid",
		"dir",
		"seq",
		"dh",
		"nonce",
		"ct",
		"tag"
	]) if (body[key] === void 0) throw new Error(`e2e envelope missing ${key}`);
	if (body.v !== 1 || body.dir !== "c2s" && body.dir !== "s2c") throw new Error("e2e envelope invalid");
	if (typeof body.sid !== "string" || typeof body.dh !== "string" || typeof body.nonce !== "string" || typeof body.ct !== "string" || typeof body.tag !== "string" || typeof body.seq !== "number") throw new Error("e2e envelope fields invalid");
	return {
		v: 1,
		sid: body.sid,
		dir: body.dir,
		seq: body.seq,
		dh: body.dh,
		nonce: body.nonce,
		ct: body.ct,
		tag: body.tag
	};
}
var E2eRegistry = class {
	records = /* @__PURE__ */ new Map();
	prune(now) {
		for (const [id, record] of this.records) if (record.expiresAt <= now || record.lastUsedAt + SESSION_TTL_MS <= now) this.records.delete(id);
		while (this.records.size >= MAX_SESSIONS) {
			const oldest = [...this.records.entries()].sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt)[0];
			if (oldest === void 0) break;
			this.records.delete(oldest[0]);
		}
	}
	hello(deviceId, clientPublicKey) {
		const now = Date.now();
		this.prune(now);
		if (this.records.size >= MAX_SESSIONS) throw new Error("e2e session budget exhausted");
		const clientRaw = decodePublicKey(clientPublicKey);
		const server = createE2eKeyPair();
		const salt = randomBytes(16);
		const sessionId = randomBytes(18).toString("base64url");
		const ratchet = new DoubleRatchet(deriveSharedSecret(server.privateKey, clientRaw), salt, sessionId, "server", server, clientRaw);
		const expiresAt = now + SESSION_TTL_MS;
		this.records.set(sessionId, {
			deviceId,
			ratchet,
			createdAt: now,
			expiresAt,
			lastUsedAt: now
		});
		return Object.freeze({
			sessionId,
			serverPublicKey: publicKeyString(server.publicKey),
			salt: salt.toString("base64url"),
			algorithm: E2E_ALGORITHM,
			expiresAt
		});
	}
	record(deviceId, sessionId, now) {
		const record = this.records.get(sessionId);
		if (record === void 0) throw new Error("e2e session not found");
		if (record.deviceId !== deviceId) throw new Error("e2e session device mismatch");
		if (record.expiresAt <= now || now - record.createdAt > SESSION_TTL_MS) {
			this.records.delete(sessionId);
			throw new Error("e2e session expired");
		}
		record.lastUsedAt = now;
		return record;
	}
	/** Open a POST request sealed by the client. The returned seal function closes the response. */
	openRequest(deviceId, sessionId, body) {
		const now = Date.now();
		const record = this.record(deviceId, sessionId, now);
		return {
			plaintext: record.ratchet.open(parseEnvelope(body)),
			seal: (response) => record.ratchet.seal(response)
		};
	}
	/** GET has no request envelope; the response still consumes a server send-chain step. */
	openResponseOnly(deviceId, sessionId) {
		const now = Date.now();
		const record = this.record(deviceId, sessionId, now);
		return { seal: (response) => record.ratchet.seal(response) };
	}
	status() {
		this.prune(Date.now());
		return { sessions: this.records.size };
	}
};
/** Marker object carried inside an ordinary JSON response. */
function sealedBody(envelope) {
	return { dsh_e2e: envelope };
}
function isSealedBody(value) {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const envelope = value.dsh_e2e;
	try {
		parseEnvelope(envelope);
		return true;
	} catch {
		return false;
	}
}
//#endregion
//#region src/client-module-recovery.ts
const CLIENT_MODULE_RECOVERY_COPY = {
	zh: {
		title: "移动页面模块需要调整",
		explanation: "电脑上的插件或依赖关系已变化，之前保存的模块选择无法加载当前页面。",
		scope: "可为本设备加载全部模块并重新打开 DSH。不会修改电脑默认设置、其他设备或已安装的插件。",
		action: "为本设备加载全部模块并重试",
		working: "正在更新本设备的模块选择…",
		failed: "未能恢复。请确认电脑和远程通道仍在线，然后重试。"
	},
	en: {
		title: "Mobile page modules need attention",
		explanation: "The computer’s plugins or dependencies have changed. The saved module selection can no longer load this page.",
		scope: "Load all modules for this device and reopen DSH. Computer defaults, other devices, and installed plugins are unchanged.",
		action: "Load all modules for this device and retry",
		working: "Updating this device’s module selection…",
		failed: "Could not restore the page. Check that the computer and remote connection are online, then retry."
	},
	it: {
		title: "I moduli della pagina mobile richiedono attenzione",
		explanation: "I plugin o le dipendenze del computer sono cambiati. La selezione salvata non può più caricare questa pagina.",
		scope: "Carica tutti i moduli per questo dispositivo e riapri DSH. I predefiniti del computer, gli altri dispositivi e i plugin installati non cambiano.",
		action: "Carica tutti i moduli per questo dispositivo e riprova",
		working: "Aggiornamento dei moduli per questo dispositivo…",
		failed: "Ripristino non riuscito. Verifica che il computer e la connessione remota siano online, poi riprova."
	}
};
/** Render an explicit device-only recovery action without interpolating graph diagnostics or credentials.
* @param locale - Negotiated browser display language.
* @returns An owned HTML page which changes no selection until the user activates its button.
*/
function renderClientModuleRecoveryPage(locale) {
	const copy = CLIENT_MODULE_RECOVERY_COPY[locale];
	return `<!doctype html>
<html lang="${locale === "zh" ? "zh-CN" : locale}">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="color-scheme" content="light dark"><title>${copy.title}</title>
<style>
body{margin:0;background:Canvas;color:CanvasText;font:16px/1.5 system-ui,sans-serif}
main{box-sizing:border-box;max-width:640px;margin:32px auto;padding:24px max(24px,env(safe-area-inset-left)) 24px max(24px,env(safe-area-inset-right));overflow-wrap:anywhere}
h1{font-size:24px;line-height:1.3}button{min-height:48px;max-width:100%;padding:12px 20px;border:1px solid ButtonText;border-radius:12px;background:ButtonFace;color:ButtonText;font:inherit;cursor:pointer}
button:focus-visible{outline:2px solid Highlight;outline-offset:3px}button:disabled{opacity:.6;cursor:wait}#recovery-status{min-height:1.5em}
</style></head>
<body><main><h1>${copy.title}</h1><p>${copy.explanation}</p><p>${copy.scope}</p>
<button id="load-all-modules" type="button">${copy.action}</button><p id="recovery-status" role="status" aria-live="polite"></p>
</main><script>${renderClientModuleRecoveryScript(locale)}<\/script></body></html>
`;
}
/** Render the fixed same-origin action; CSRF values are read from the active browser cookie only at user activation.
* @param locale - Negotiated browser display language.
* @returns JavaScript that preserves selections on failure and reloads only after an authorized save succeeds.
*/
function renderClientModuleRecoveryScript(locale) {
	const copy = CLIENT_MODULE_RECOVERY_COPY[locale];
	return `(() => {
  const button = document.getElementById('load-all-modules')
  const status = document.getElementById('recovery-status')
  button.addEventListener('click', async () => {
    if (button.disabled) return
    button.disabled = true
    status.textContent = ${JSON.stringify(copy.working)}
    try {
      const values = document.cookie.split(';').map(value => value.trim())
      const host = values.filter(value => value.startsWith('__Host-dsh_ma_csrf='))
      const candidates = host.length === 0 ? values.filter(value => value.startsWith('dsh_ma_csrf=')) : host
      if (candidates.length !== 1) throw new Error('csrf_unavailable')
      const csrf = candidates[0].slice(candidates[0].indexOf('=') + 1)
      const response = await fetch('/mobile-access/client-modules', {
        method: 'POST', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
        headers: { 'content-type': 'application/json', 'x-yuyuan-mobile-csrf': csrf },
        body: JSON.stringify({ excludedClientModules: [] }),
      })
      if (!response.ok) throw new Error('recovery_failed')
      location.reload()
    } catch {
      status.textContent = ${JSON.stringify(copy.failed)}
      button.disabled = false
    }
  })
})()`;
}
//#endregion
//#region src/mobile-compat-bootstrap.ts
const MOBILE_COMPAT_PATH = `${AUTH_PREFIX}/compat.js`;
/**
* Read one attribute out of a tag body.
*
* A plain `/\snonce\s*=/` search can be fooled by a value that merely contains the
* text, and cannot tell a double-quoted attribute from a single-quoted one. Walking
* `name=value` pairs consumes each quoted value whole, so the attribute that is
* actually present is the one returned.
*/
function attributeValue(tag, name) {
	for (const match of tag.matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*("[^"]*"|'[^']*')/gu)) {
		const attribute = match[1];
		const raw = match[2];
		if (attribute === void 0 || raw === void 0) continue;
		if (attribute.toLowerCase() === name) return raw.slice(1, -1);
	}
}
/** Character ranges covered by an HTML comment, where markup is inert text. */
function commentRanges(html) {
	return [...html.matchAll(/<!--[\s\S]*?-->/gu)].map((match) => [match.index, match.index + match[0].length]);
}
/** Mark an authenticated Gateway document without changing its layout, transport or module selection. */
function ensureMobileGatewayMarker(html) {
	const comments = commentRanges(html);
	const first = [...html.matchAll(/<script\b[^>]*>/giu)].find((match) => !comments.some(([start, end]) => match.index >= start && match.index < end));
	if (first === void 0) return html;
	return `${html.slice(0, first.index)}<meta name="dsh-mobile-gateway" content="authenticated">${html.slice(first.index)}`;
}
/**
* Load the compatibility bundle synchronously, before the first DSH script.
*
* Returns the HTML unchanged when there is no executable script to anchor to.
* The bundle supplies missing browser APIs before the page's scripts execute.
*/
function ensureMobileCompatibility(html) {
	const comments = commentRanges(html);
	const isInert = (at) => comments.some(([start, end]) => at >= start && at < end);
	const scripts = [...html.matchAll(/<script\b[^>]*>/giu)].filter((match) => !isInert(match.index));
	if (scripts.length === 0) return html;
	if (scripts.some((match) => attributeValue(match[0], "src") === MOBILE_COMPAT_PATH)) return html;
	const first = scripts[0];
	if (first === void 0) return html;
	const nonce = attributeValue(first[0], "nonce")?.replace(/["'<>\s]/gu, "") ?? "";
	const attribute = nonce === "" ? "" : ` nonce="${nonce}"`;
	const script = `<script src="${MOBILE_COMPAT_PATH}"${attribute}><\/script>`;
	return `${html.slice(0, first.index)}${script}${html.slice(first.index)}`;
}
/** Maximum sizes enforced when reading local extension files. */
const EXTENSION_LIMITS = Object.freeze({
	manifest: 65536,
	script: 1048576,
	css: 524288,
	asset: 8388608,
	assetFiles: 256,
	assetBytes: 33554432,
	assetDepth: 8
});
//#endregion
//#region src/http-cache.ts
/** Entity-tag handling for authenticated GET and HEAD cache validation. */
const ENTITY_TAG = /^[\t ]*(?:W\/)?("[\x21\x23-\x7e\x80-\xff]*")[\t ]*$/u;
const ENTITY_TAG_LIST_ITEM = /(?:W\/)?"[\x21\x23-\x7e\x80-\xff]*"/gu;
/**
* Compare a GET or HEAD If-None-Match field with an existing representation.
* Invalid fields do not match; empty list elements are ignored per HTTP list syntax.
* @param field - The received conditional request field.
* @param etag - The selected representation's valid entity tag.
* @returns Whether the representation is unchanged under weak comparison.
*/
function matchesIfNoneMatch(field, etag) {
	if (field === void 0) return false;
	const current = ENTITY_TAG.exec(etag)?.[1];
	if (current === void 0) return false;
	if (/^[\t ]*\*[\t ]*$/u.test(field)) return true;
	let cursor = 0;
	let count = 0;
	let matches = false;
	for (const item of field.matchAll(ENTITY_TAG_LIST_ITEM)) {
		const gap = field.slice(cursor, item.index);
		if (!(count === 0 ? /^[\t ,]*$/u : /^[\t ]*,[\t ,]*$/u).test(gap)) return false;
		if ((item[0].startsWith("W/") ? item[0].slice(2) : item[0]) === current) matches = true;
		cursor = item.index + item[0].length;
		count++;
	}
	return count > 0 && /^[\t ,]*$/u.test(field.slice(cursor)) && matches;
}
/**
* Keep an upstream validator usable after lossless content encoding changes.
* @param etag - An upstream entity tag, if supplied.
* @returns A weak quoted entity tag, or undefined for an absent or invalid tag.
*/
function weakenEntityTag(etag) {
	const opaque = etag === void 0 ? void 0 : ENTITY_TAG.exec(etag)?.[1];
	return opaque === void 0 ? void 0 : `W/${opaque}`;
}
//#endregion
//#region src/websocket-compression.ts
function payloadBytes(data) {
	if (Array.isArray(data)) return data.reduce((bytes, part) => bytes + part.byteLength, 0);
	return data.byteLength;
}
function forwardableClose(code) {
	return code >= 1e3 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006 || code >= 3e3 && code <= 4999;
}
/**
* Bridge an authorized HTTP upgrade, negotiating compression only with the client.
* Errors after acceptance close both legs. Socket destruction by the gateway also
* releases the ws wrappers, pending compression, and handshake/close timers.
* @param request - validated browser upgrade request.
* @param client - gateway-owned client socket, paused during authorization.
* @param upstream - gateway-owned loopback socket, connecting or connected.
* @param head - bytes the HTTP parser read after the client's upgrade headers.
* @param target - validated upstream URL, including the original query.
* @param upstreamCookie - gateway's signed upstream cookie; browser cookies are discarded.
* @param options - resolved message, queue, and compression limits.
* @param handshakeTimeoutMs - maximum handshake and close-handshake duration.
* @returns fulfillment after both HTTP upgrades are accepted, or rejection before acceptance.
*/
function bridgeCompressedWebSocket(request, client, upstream, head, target, upstreamCookie, options, handshakeTimeoutMs) {
	return new Promise((resolve, reject) => {
		let incoming;
		let outgoing;
		let server;
		let accepted = false;
		let stopped = false;
		let closing = false;
		let closeTimer;
		const handshakeTimer = setTimeout(() => {
			stop(/* @__PURE__ */ new Error("WebSocket bridge handshake timed out"));
		}, handshakeTimeoutMs);
		handshakeTimer.unref();
		const stop = (error) => {
			if (stopped) return;
			stopped = true;
			clearTimeout(handshakeTimer);
			clearTimeout(closeTimer);
			if (!accepted) reject(error);
			incoming?.terminate();
			outgoing?.terminate();
			client.destroy();
			upstream.destroy();
			server?.close();
		};
		const finish = () => {
			if (incoming?.readyState === WebSocket$1.CLOSED && outgoing?.readyState === WebSocket$1.CLOSED) stop(/* @__PURE__ */ new Error("WebSocket bridge closed"));
		};
		const beginClose = (code, reason) => {
			if (!accepted) {
				stop(new Error(reason));
				return;
			}
			if (stopped || closing) return;
			closing = true;
			incoming?.resume();
			outgoing?.resume();
			for (const socket of [incoming, outgoing]) if (socket?.readyState === WebSocket$1.OPEN) socket.close(code, reason);
			closeTimer = setTimeout(() => {
				stop(/* @__PURE__ */ new Error("WebSocket bridge close timed out"));
			}, handshakeTimeoutMs);
			closeTimer.unref();
		};
		const socketError = (error) => {
			stop(error);
		};
		const socketClosed = () => {
			if (!accepted) stop(/* @__PURE__ */ new Error("WebSocket socket closed before acceptance"));
		};
		client.on("error", socketError);
		upstream.on("error", socketError);
		client.once("close", socketClosed);
		upstream.once("close", socketClosed);
		const wsError = (error) => {
			if (!accepted) {
				stop(error);
				return;
			}
			beginClose(error.code === "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH" ? 1009 : 1011, error.code === "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH" ? "Message too large" : "WebSocket bridge failed");
		};
		const attachRelay = (source, destination) => {
			let queuedBytes = 0;
			const send = (bytes, operation) => {
				if (stopped || closing) return;
				if (destination.readyState !== WebSocket$1.OPEN) {
					beginClose(1011, "WebSocket peer unavailable");
					return;
				}
				const queued = bytes + 14;
				if (queued > options.maxQueuedBytes - queuedBytes) {
					beginClose(1009, "WebSocket queue limit");
					return;
				}
				queuedBytes += queued;
				source.pause();
				const complete = (error) => {
					queuedBytes -= queued;
					if (error != null) {
						wsError(error);
						return;
					}
					if (!stopped && !closing && queuedBytes === 0 && source.readyState === WebSocket$1.OPEN) source.resume();
				};
				try {
					operation(complete);
				} catch (error) {
					complete(error instanceof Error ? error : /* @__PURE__ */ new Error("WebSocket forwarding failed"));
				}
			};
			source.on("message", (data, binary) => {
				const bytes = payloadBytes(data);
				if (bytes > options.maxMessageBytes) {
					beginClose(1009, "Message too large");
					return;
				}
				send(bytes, (callback) => {
					destination.send(data, {
						binary,
						compress: destination === incoming
					}, callback);
				});
			});
			source.on("ping", (data) => {
				send(data.byteLength, (callback) => {
					destination.ping(data, void 0, callback);
				});
			});
			source.on("pong", (data) => {
				send(data.byteLength, (callback) => {
					destination.pong(data, void 0, callback);
				});
			});
			source.on("close", (code, reason) => {
				if (stopped) return;
				if (code === 1006 || !forwardableClose(code) && code !== 1005) {
					stop(/* @__PURE__ */ new Error("WebSocket peer closed without a valid close frame"));
					return;
				}
				closing = true;
				destination.resume();
				if (destination.readyState === WebSocket$1.OPEN) {
					if (code === 1005) destination.close();
					else destination.close(code, reason);
				}
				closeTimer ??= setTimeout(() => {
					stop(/* @__PURE__ */ new Error("WebSocket bridge close timed out"));
				}, handshakeTimeoutMs);
				closeTimer.unref();
				finish();
			});
		};
		try {
			if (client.destroyed || upstream.destroyed) throw new Error("WebSocket socket is already closed");
			const protocolHeader = request.headers["sec-websocket-protocol"];
			const protocols = typeof protocolHeader === "string" ? protocolHeader.split(",").map((protocol) => protocol.trim()) : [];
			const url = new URL(target);
			url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
			outgoing = new WebSocket$1(url, protocols, {
				createConnection: () => upstream,
				handshakeTimeout: handshakeTimeoutMs,
				perMessageDeflate: false,
				autoPong: false,
				followRedirects: false,
				maxPayload: options.maxMessageBytes,
				headers: {
					host: target.host,
					origin: target.origin,
					"sec-fetch-site": "same-origin",
					...upstreamCookie === void 0 ? {} : { cookie: upstreamCookie }
				}
			});
			outgoing.on("error", wsError);
			outgoing.once("close", () => {
				if (!accepted) stop(/* @__PURE__ */ new Error("Upstream WebSocket closed before acceptance"));
				else finish();
			});
			outgoing.once("open", () => {
				if (stopped || client.destroyed) {
					stop(/* @__PURE__ */ new Error("Client closed before WebSocket acceptance"));
					return;
				}
				upstream.setTimeout(0);
				server = new WebSocketServer({
					noServer: true,
					clientTracking: false,
					autoPong: false,
					maxPayload: options.maxMessageBytes,
					handleProtocols: () => outgoing?.protocol || false,
					perMessageDeflate: {
						clientNoContextTakeover: true,
						serverNoContextTakeover: true,
						threshold: options.thresholdBytes,
						concurrencyLimit: options.concurrencyLimit,
						zlibDeflateOptions: { level: options.level }
					}
				});
				server.on("error", wsError);
				try {
					server.handleUpgrade(request, client, head, (socket) => {
						incoming = socket;
						incoming.on("error", wsError);
						incoming.once("close", finish);
						attachRelay(incoming, outgoing);
						attachRelay(outgoing, incoming);
						accepted = true;
						clearTimeout(handshakeTimer);
						incoming.resume();
						resolve();
					});
				} catch (error) {
					stop(error instanceof Error ? error : /* @__PURE__ */ new Error("Client WebSocket upgrade failed"));
				}
			});
		} catch (error) {
			stop(error instanceof Error ? error : /* @__PURE__ */ new Error("WebSocket bridge setup failed"));
		}
	});
}
//#endregion
//#region src/version.ts
const manifest = createRequire(import.meta.url)("../package.json");
/** Version of the installed DSH Mobile plugin package. */
const DSH_MOBILE_VERSION = typeof manifest.version === "string" ? manifest.version : "unknown";
/** Oldest Android App release supported by this plugin generation. */
const MINIMUM_ANDROID_APP_VERSION = "0.0.1";
//#endregion
//#region src/computer-images.ts
const MAX_ENTRIES = 500;
const MAX_IMAGE_BYTES = 20971520;
const IMAGE_TYPES = Object.freeze({
	".gif": "image/gif",
	".jpeg": "image/jpeg",
	".jpg": "image/jpeg",
	".png": "image/png",
	".webp": "image/webp"
});
/** Normalize an optional mobile-browser path without rebasing relative input. */
function resolveComputerImagePath(path) {
	if (path === null || path === "") return homedir();
	if (!isAbsolute(path) || path.includes("\0")) throw new HttpError(400, "bad_path");
	return resolve(path);
}
/** List folders and supported image files without following symbolic links. */
async function listComputerImages(path, signal) {
	signal?.throwIfAborted();
	const target = resolveComputerImagePath(path);
	const rows = [];
	let truncated = false;
	let directory;
	try {
		directory = await opendir(target);
		for await (const entry of directory) {
			signal?.throwIfAborted();
			if (entry.isSymbolicLink()) continue;
			const kind = entry.isDirectory() ? "directory" : IMAGE_TYPES[extname(entry.name).toLowerCase()] === void 0 ? void 0 : "image";
			if (kind === void 0) continue;
			if (rows.length === MAX_ENTRIES) {
				truncated = true;
				break;
			}
			rows.push({
				kind,
				name: entry.name,
				path: resolve(target, entry.name)
			});
		}
	} catch (error) {
		if (signal?.aborted) throw signal.reason;
		throw new HttpError(404, "directory_unavailable");
	} finally {
		await directory?.close().catch(() => void 0);
	}
	rows.sort((left, right) => left.kind === right.kind ? left.name.localeCompare(right.name) : left.kind === "directory" ? -1 : 1);
	const parent = dirname(target);
	return Object.freeze({
		path: target,
		...parent === target ? {} : { parent },
		entries: Object.freeze(rows),
		truncated
	});
}
/** Read one bounded regular image file selected by an authenticated device. */
async function readComputerImage(path, signal) {
	signal?.throwIfAborted();
	const target = resolveComputerImagePath(path);
	const contentType = IMAGE_TYPES[extname(target).toLowerCase()];
	if (contentType === void 0) throw new HttpError(415, "unsupported_file_type");
	let info;
	try {
		info = await lstat(target);
	} catch {
		throw new HttpError(404, "file_unavailable");
	}
	if (!info.isFile() || info.isSymbolicLink()) throw new HttpError(404, "file_unavailable");
	if (info.size > MAX_IMAGE_BYTES) throw new HttpError(413, "file_too_large");
	try {
		return {
			body: await readFile(target, { signal }),
			contentType,
			name: basename(target)
		};
	} catch (error) {
		if (signal?.aborted) throw signal.reason;
		throw new HttpError(404, "file_unavailable");
	}
}
//#endregion
//#region src/extension-worker.ts
/** Supervise opt-in local hosts without executing extension code on the DSH thread. */
/** JSON bytes serialized and size-checked inside the worker. */
var PreparedJsonResult = class {
	bytes;
	constructor(bytes) {
		this.bytes = bytes;
	}
};
/** Identify worker results without invoking an extension serializer in the gateway. */
function isPreparedJson(value) {
	return value instanceof PreparedJsonResult;
}
/** Resolve the installed standalone entry adjacent to the plugin bundle. */
function defaultExtensionWorkerModule() {
	return new URL("./extension-worker-runtime.mjs", import.meta.url);
}
/** Every thread counts until actual exit, including activation, retirement and termination. */
var ExtensionWorkerBudget = class {
	maximum;
	count = 0;
	constructor(maximum) {
		this.maximum = maximum;
	}
	get current() {
		return this.count;
	}
	reserve() {
		if (this.count >= this.maximum) throw new MobileExtensionError("extension_worker_limit", "local extension worker limit reached", 503);
		this.count += 1;
		let released = false;
		return () => {
			if (!released) {
				released = true;
				this.count -= 1;
			}
		};
	}
};
/** Diagnostic count; production admission uses an instance-owned budget. */
const activeWorkerCount = { current: 0 };
const LIFECYCLE_ID = "lifecycle";
/** Node accepts quoted NODE_OPTIONS words; inspect option names without exposing their values. */
function nodeOptionWords(value) {
	const words = [];
	let word = "";
	let quoted = false;
	let escaped = false;
	for (const character of value) {
		if (escaped) {
			word += character;
			escaped = false;
			continue;
		}
		if (character === "\\") {
			escaped = true;
			continue;
		}
		if (character === "\"") {
			quoted = !quoted;
			continue;
		}
		if (/\s/u.test(character) && !quoted) {
			if (word !== "") {
				words.push(word);
				word = "";
			}
			continue;
		}
		word += character;
	}
	if (word !== "") words.push(word);
	return words;
}
/** Known parent V8 heap flags take precedence over Worker resourceLimits. */
function parentWorkerHeapOverrides(argv, nodeOptions) {
	const heapFlags = /* @__PURE__ */ new Set([
		"--max-old-space-size",
		"--max-semi-space-size",
		"--max-heap-size",
		"--max-old-space-size-percentage"
	]);
	const found = /* @__PURE__ */ new Set();
	for (const argument of [...argv, ...nodeOptionWords(nodeOptions ?? "")]) {
		const name = argument.split("=", 1)[0].replaceAll("_", "-");
		if (heapFlags.has(name)) found.add(name);
	}
	return Object.freeze([...found]);
}
const initialNodeOptions = process.env.NODE_OPTIONS;
var ExtensionWorkerHost = class {
	options;
	limits;
	worker;
	pending = /* @__PURE__ */ new Map();
	routePending = /* @__PURE__ */ new Map();
	streams = /* @__PURE__ */ new Map();
	detachedRoutes = /* @__PURE__ */ new Set();
	executionGrace = /* @__PURE__ */ new Map();
	exited;
	unavailableController = new AbortController();
	termination;
	activation;
	dead = false;
	disposed = false;
	maxBufferedBytes = 0;
	cancelledStreams = 0;
	logWindowStart = Date.now();
	logCount = 0;
	stdioBytes = 0;
	stdioResume;
	constructor(options) {
		this.options = options;
		this.limits = resolveHostExecution(options.limits);
		const overrides = new Set(parentWorkerHeapOverrides(process.execArgv, initialNodeOptions));
		for (const flag of parentWorkerHeapOverrides([], process.env.NODE_OPTIONS)) overrides.add(flag);
		if (overrides.size > 0) throw new MobileExtensionError("extension_worker_heap_override", `worker heap limits require launching DSH without ${[...overrides].join(", ")}`, 503);
		const release = options.budget?.reserve() ?? (() => void 0);
		try {
			this.worker = new Worker(options.workerModule, {
				workerData: { limits: this.limits },
				stdout: true,
				stderr: true,
				resourceLimits: {
					maxOldGenerationSizeMb: this.limits.maxOldGenerationSizeMb,
					maxYoungGenerationSizeMb: this.limits.maxYoungGenerationSizeMb,
					stackSizeMb: this.limits.stackSizeMb
				}
			});
		} catch (error) {
			release();
			throw error;
		}
		const drainConsole = (chunk) => {
			this.stdioBytes += chunk.byteLength;
			if (this.stdioBytes < this.limits.logMessageBytes * this.limits.logMessagesPerWindow || this.stdioResume !== void 0) return;
			this.worker.stdout?.pause();
			this.worker.stderr?.pause();
			this.stdioResume = setTimeout(() => {
				this.stdioResume = void 0;
				this.stdioBytes = 0;
				if (!this.dead) {
					this.worker.stdout?.resume();
					this.worker.stderr?.resume();
				}
			}, this.limits.logWindowMs);
			this.stdioResume.unref();
		};
		this.worker.stdout?.on("data", drainConsole);
		this.worker.stderr?.on("data", drainConsole);
		this.worker.unref();
		activeWorkerCount.current += 1;
		this.exited = new Promise((resolve) => {
			this.worker.once("exit", () => {
				this.dead = true;
				if (this.stdioResume !== void 0) clearTimeout(this.stdioResume);
				this.markUnavailable();
				release();
				activeWorkerCount.current -= 1;
				for (const timer of this.executionGrace.values()) clearTimeout(timer);
				this.executionGrace.clear();
				const error = this.unavailable();
				for (const entry of this.pending.values()) {
					entry.cleanup();
					entry.reject(error);
				}
				for (const entry of this.routePending.values()) {
					entry.cleanup();
					entry.reject(error);
				}
				this.pending.clear();
				this.routePending.clear();
				this.detachedRoutes.clear();
				for (const live of this.streams.values()) {
					if (live.cancelTimer !== void 0) clearTimeout(live.cancelTimer);
					live.bridge.destroy(error);
				}
				this.streams.clear();
				resolve();
			});
		});
		this.worker.on("message", (raw) => {
			try {
				this.handleMessage(raw);
			} catch (error) {
				this.terminate("invalid-worker-message");
			}
		});
		this.worker.on("error", () => {
			this.terminate("worker-error");
		});
	}
	/** A stopped generation never silently respawns. */
	available() {
		return !this.dead && this.termination === void 0 && !this.disposed && !this.unavailableController.signal.aborted;
	}
	/** Activate once and receive executable-free registration metadata. */
	async activate() {
		let timer;
		try {
			const reply = new Promise((resolve, reject) => {
				this.pending.set(LIFECYCLE_ID, {
					resolve,
					reject,
					cleanup: () => void 0
				});
				this.post({
					kind: "activate",
					id: LIFECYCLE_ID,
					hostFile: this.options.hostFile,
					generation: this.options.generation,
					manifest: this.options.manifest
				});
			});
			await Promise.race([reply, new Promise((_, reject) => {
				timer = setTimeout(() => reject(new MobileExtensionError("host_load_timeout", "extension worker activation timed out", 500)), this.options.activationTimeoutMs ?? this.limits.activationTimeoutMs);
			})]);
			if (this.activation === void 0) throw new MobileExtensionError("host_activation_failed", "extension worker activation failed", 500);
			return this.activation;
		} catch (error) {
			await this.terminate("activation-failed");
			throw error;
		} finally {
			if (timer !== void 0) clearTimeout(timer);
		}
	}
	actionMetadata() {
		return this.activation?.actions ?? [];
	}
	routeMetadata() {
		return this.activation?.routes ?? [];
	}
	/** Underlying action: settles only when execution completes or the thread exits. */
	invokeExecution(action, input, caller) {
		if (!this.available()) return Promise.reject(this.unavailable());
		if (caller.signal.aborted) return Promise.reject(caller.signal.reason);
		const id = randomUUID();
		return new Promise((resolve, reject) => {
			const onAbort = () => {
				this.post({
					kind: "cancel",
					id
				});
				this.armExecutionGrace(id);
			};
			caller.signal.addEventListener("abort", onAbort, { once: true });
			this.pending.set(id, {
				resolve,
				reject,
				cleanup: () => {
					caller.signal.removeEventListener("abort", onAbort);
					this.settleExecutionGrace(id);
				}
			});
			try {
				this.post({
					kind: "invoke",
					id,
					action,
					deviceId: caller.deviceId,
					input
				});
			} catch (error) {
				this.pending.get(id)?.cleanup();
				this.pending.delete(id);
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}
	/** Direct caller budget; service dispatch observes invokeExecution separately. */
	invoke(action, input, caller) {
		return this.callerBudget((signal) => this.invokeExecution(action, input, {
			...caller,
			signal
		}), caller.signal, this.actionMetadata().find((entry) => entry.name === action)?.timeoutMs ?? this.limits.operationTimeoutMs, "extension_action_timeout");
	}
	/** Underlying route: late streams are cancelled and observed to confirmed end. */
	handleRouteExecution(routeIndex, request) {
		if (!this.available()) return Promise.reject(this.unavailable());
		if (request.signal.aborted) return Promise.reject(request.signal.reason);
		const id = randomUUID();
		return new Promise((resolve, reject) => {
			const onAbort = () => {
				this.post({
					kind: "cancel",
					id
				});
				if (this.routePending.has(id)) {
					this.detachedRoutes.add(id);
					this.armExecutionGrace(id);
				}
				this.cancelStream(id);
			};
			request.signal.addEventListener("abort", onAbort, { once: true });
			this.routePending.set(id, {
				resolve,
				reject,
				cleanup: () => {
					request.signal.removeEventListener("abort", onAbort);
					this.settleExecutionGrace(id);
				}
			});
			try {
				this.post({
					kind: "route",
					id,
					routeIndex,
					method: request.method,
					path: request.pathname,
					query: [...request.query.entries()],
					headers: request.headers,
					body: new Uint8Array(request.body),
					deviceId: request.deviceId
				});
			} catch (error) {
				this.routePending.get(id)?.cleanup();
				this.routePending.delete(id);
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}
	/** Handler budget ends at stream-start; stream lifetime remains cancellation-bound. */
	handleRoute(routeIndex, request) {
		return this.callerBudget((signal) => this.handleRouteExecution(routeIndex, {
			...request,
			signal
		}), request.signal, this.routeMetadata()[routeIndex]?.timeoutMs ?? this.limits.operationTimeoutMs, "extension_route_timeout", true);
	}
	async callerBudget(start, external, timeoutMs, code, holdForStream = false) {
		const controller = new AbortController();
		let timer;
		let detach;
		const onAbort = () => {
			controller.abort(external.reason);
			detach?.(external.reason ?? new MobileExtensionError("extension_cancelled", "caller cancelled", 409));
		};
		const onUnavailable = () => {
			detach?.(this.unavailableController.signal.reason);
		};
		if (external.aborted) throw external.reason;
		if (!this.available()) throw this.unavailable();
		external.addEventListener("abort", onAbort, { once: true });
		this.unavailableController.signal.addEventListener("abort", onUnavailable, { once: true });
		const release = () => {
			external.removeEventListener("abort", onAbort);
			this.unavailableController.signal.removeEventListener("abort", onUnavailable);
			if (timer !== void 0) clearTimeout(timer);
		};
		let retained = false;
		try {
			const result = await Promise.race([start(controller.signal), new Promise((_, reject) => {
				detach = reject;
				timer = setTimeout(() => {
					const error = new MobileExtensionError(code, "extension operation timed out", 500);
					controller.abort(error);
					reject(error);
				}, timeoutMs);
			})]);
			if (holdForStream && result !== null && typeof result === "object" && "body" in result && result.body instanceof Readable) {
				retained = true;
				result.body.once("close", release);
				result.body.once("end", release);
			}
			return result;
		} finally {
			if (timer !== void 0) clearTimeout(timer);
			if (!retained) release();
		}
	}
	streamStats() {
		return {
			activeStreams: [...this.streams.values()].filter((live) => !live.ended).length,
			maxBufferedBytes: this.maxBufferedBytes,
			cancelledStreams: this.cancelledStreams,
			bufferedBytes: this.totalUnacked()
		};
	}
	/** Graceful effects cleanup followed by termination; completion requires actual exit. */
	async dispose() {
		if (!this.available()) {
			await this.terminate("dispose-unavailable");
			return;
		}
		this.disposed = true;
		let timer;
		try {
			const reply = new Promise((resolve, reject) => {
				this.pending.set(LIFECYCLE_ID, {
					resolve,
					reject,
					cleanup: () => void 0
				});
				this.post({
					kind: "dispose",
					id: LIFECYCLE_ID
				});
			});
			await Promise.race([reply, new Promise((resolve) => {
				timer = setTimeout(resolve, this.limits.disposeGraceMs);
			})]);
		} finally {
			if (timer !== void 0) clearTimeout(timer);
			await this.terminate("disposed");
		}
	}
	whenExited() {
		return this.exited;
	}
	/** Stop admission now, retain execution/budget ownership until confirmed thread exit. */
	terminate(reason) {
		this.markUnavailable();
		this.termination ??= (async () => {
			if (!this.dead) await this.worker.terminate();
			await this.exited;
		})();
		this.termination.catch(() => void 0);
		return this.termination;
	}
	unavailable() {
		return new MobileExtensionError("extension_host_unavailable", `extension ${this.options.manifest.id} worker is unavailable; explicit recovery is required`, 503);
	}
	markUnavailable() {
		if (this.unavailableController.signal.aborted) return;
		const error = this.unavailable();
		this.unavailableController.abort(error);
		try {
			this.options.onUnavailable?.(error);
		} catch (cause) {}
	}
	armExecutionGrace(id) {
		if (this.executionGrace.has(id) || !this.available()) return;
		const timer = setTimeout(() => {
			this.executionGrace.delete(id);
			if (this.pending.has(id) || this.routePending.has(id)) this.terminate("cancel-unresponsive");
		}, this.limits.cancelGraceMs);
		timer.unref();
		this.executionGrace.set(id, timer);
	}
	settleExecutionGrace(id) {
		const timer = this.executionGrace.get(id);
		if (timer !== void 0) clearTimeout(timer);
		this.executionGrace.delete(id);
	}
	post(message) {
		if (!this.dead && this.termination === void 0) this.worker.postMessage(message);
	}
	handleMessage(raw) {
		if (this.dead || raw === null || typeof raw !== "object") return;
		const message = raw;
		if (message.kind === "log") {
			if (message.level !== "debug" && message.level !== "info" && message.level !== "warn" && message.level !== "error") return;
			if (!Array.isArray(message.args) || message.args.some((arg) => typeof arg !== "string")) return;
			if (Date.now() - this.logWindowStart >= this.limits.logWindowMs) {
				this.logWindowStart = Date.now();
				this.logCount = 0;
			}
			if (++this.logCount > this.limits.logMessagesPerWindow || Buffer.byteLength(message.args.join("")) > this.limits.logMessageBytes) return;
			try {
				this.options.logger[message.level](...message.args);
			} catch (error) {}
			return;
		}
		if (typeof message.runtimeId !== "string") return;
		if (this.activation !== void 0 && message.runtimeId !== this.activation.runtimeId) return;
		if (message.kind === "activated") {
			if (this.activation !== void 0 || !Array.isArray(message.actions) || !Array.isArray(message.routes)) throw new Error("invalid activation metadata");
			const actions = message.actions;
			const routes = message.routes;
			if (actions.length + routes.length > this.limits.maxRegistrations) throw new Error("worker registration limit exceeded");
			for (const action of actions) if (typeof action?.name !== "string" || !/^[a-z][a-z0-9-]{0,63}$/u.test(action.name)) throw new Error("invalid action metadata");
			for (const route of routes) if (typeof route?.method !== "string" || typeof route.path !== "string") throw new Error("invalid route metadata");
			this.activation = Object.freeze({
				runtimeId: message.runtimeId,
				actions: Object.freeze(actions),
				routes: Object.freeze(routes)
			});
			const pending = this.pending.get(LIFECYCLE_ID);
			this.pending.delete(LIFECYCLE_ID);
			pending?.cleanup();
			pending?.resolve(new PreparedJsonResult(Buffer.alloc(0)));
			return;
		}
		if (typeof message.id !== "string") return;
		const id = message.id;
		if (message.kind === "result" || message.kind === "error") {
			const pending = this.pending.get(id);
			this.pending.delete(id);
			pending?.cleanup();
			if (message.kind === "result") {
				if (!(message.bytes instanceof Uint8Array) || message.bytes.byteLength > this.limits.resultMaxBytes) {
					pending?.reject(new MobileExtensionError("extension_failed", "invalid worker result", 500));
					return;
				}
				pending?.resolve(new PreparedJsonResult(Buffer.from(message.bytes)));
			} else {
				const error = new MobileExtensionError(typeof message.code === "string" ? message.code.slice(0, 64) : "extension_failed", typeof message.message === "string" ? message.message.slice(0, 500) : "extension failed", typeof message.status === "number" && Number.isInteger(message.status) && message.status >= 400 && message.status <= 599 ? message.status : 500);
				pending?.reject(error);
				const route = this.routePending.get(id);
				this.routePending.delete(id);
				this.detachedRoutes.delete(id);
				route?.cleanup();
				route?.reject(error);
			}
			return;
		}
		if (message.kind === "route-response" || message.kind === "stream-start") {
			const route = this.routePending.get(id);
			if (route === void 0) {
				if (message.kind === "stream-start") this.post({
					kind: "stream-cancel",
					id
				});
				return;
			}
			if (message.kind === "stream-start" && this.detachedRoutes.has(id)) {
				this.cancelledStreams += 1;
				this.post({
					kind: "stream-cancel",
					id
				});
				return;
			}
			const response = responseMetadata(message);
			this.routePending.delete(id);
			this.detachedRoutes.delete(id);
			if (message.kind === "route-response") {
				route.cleanup();
				if (!(message.bytes instanceof Uint8Array) || message.bytes.byteLength > this.limits.resultMaxBytes) {
					route.reject(new MobileExtensionError("invalid_route_response", "invalid worker route response", 500));
					return;
				}
				route.resolve({
					...response,
					body: Buffer.from(message.bytes)
				});
			} else {
				this.settleExecutionGrace(id);
				const live = this.openStream(id, route.cleanup);
				route.resolve({
					...response,
					body: live.bridge
				});
			}
			return;
		}
		if (message.kind === "stream-chunk") {
			const live = this.streams.get(id);
			if (live === void 0 || live.ended || live.bridge.destroyed) return;
			if (!(message.bytes instanceof Uint8Array) || message.bytes.byteLength > this.limits.streamChunkBytes || live.unacked + message.bytes.byteLength > this.limits.streamWindowBytes || this.totalUnacked() + message.bytes.byteLength > this.limits.streamAggregateBytes) throw new Error("worker exceeded stream credit");
			live.unacked += message.bytes.byteLength;
			this.maxBufferedBytes = Math.max(this.maxBufferedBytes, this.totalUnacked());
			live.bridge.push(Buffer.from(message.bytes));
			return;
		}
		if (message.kind === "stream-end" || message.kind === "stream-error") {
			this.settleExecutionGrace(id);
			const detached = this.routePending.get(id);
			if (this.detachedRoutes.delete(id)) {
				this.routePending.delete(id);
				detached?.cleanup();
				detached?.reject(new MobileExtensionError("extension_cancelled", "caller detached", 409));
			}
			const live = this.streams.get(id);
			if (live === void 0) return;
			live.ended = true;
			if (live.cancelTimer !== void 0) clearTimeout(live.cancelTimer);
			if (message.kind === "stream-error") live.bridge.destroy(new Error(typeof message.message === "string" ? message.message.slice(0, 500) : "worker stream failed"));
			else if (live.bridge.destroyed) this.streams.delete(id);
			else live.bridge.push(null);
		}
	}
	totalUnacked() {
		let total = 0;
		for (const live of this.streams.values()) total += live.unacked;
		return total;
	}
	openStream(id, cleanup) {
		const live = {
			bridge: new WorkerStreamBridge((bytes) => {
				live.unacked -= bytes;
				this.post({
					kind: "stream-ack",
					id,
					bytes
				});
			}),
			unacked: 0,
			ended: false
		};
		live.bridge.on("error", () => void 0);
		const settle = () => {
			cleanup();
			if (live.ended) {
				if (live.unacked > 0) this.post({
					kind: "stream-cancel",
					id
				});
				this.streams.delete(id);
			} else this.cancelStream(id);
		};
		live.bridge.once("end", settle);
		live.bridge.once("close", settle);
		this.streams.set(id, live);
		return live;
	}
	cancelStream(id) {
		const live = this.streams.get(id);
		if (live === void 0 || live.ended || live.cancelTimer !== void 0) return;
		this.cancelledStreams += 1;
		this.post({
			kind: "stream-cancel",
			id
		});
		live.cancelTimer = setTimeout(() => {
			if (!live.ended) this.terminate("stream-cancel-unresponsive");
		}, this.limits.streamCancelGraceMs);
		live.cancelTimer.unref();
		live.bridge.destroy();
	}
};
function responseMetadata(message) {
	const headers = {};
	let bytes = typeof message.contentType === "string" ? Buffer.byteLength(message.contentType) : 0;
	if (message.headers !== void 0) {
		if (message.headers === null || typeof message.headers !== "object" || Array.isArray(message.headers)) throw new Error("invalid response headers");
		const entries = Object.entries(message.headers);
		if (entries.length > 3) throw new Error("invalid response header count");
		for (const [key, value] of entries) {
			if (typeof value !== "string" || !/^(?:content-disposition|cache-control|etag)$/iu.test(key)) throw new Error("invalid response header");
			bytes += Buffer.byteLength(key) + Buffer.byteLength(value);
			if (bytes > 16384) throw new Error("invalid response header bytes");
			headers[key] = value;
		}
	}
	return {
		...typeof message.status === "number" ? { status: message.status } : {},
		...typeof message.contentType === "string" ? { contentType: message.contentType } : {},
		...message.headers === void 0 ? {} : { headers }
	};
}
/** Credit belongs to bytes actually removed by the consumer, including reads after source EOF. */
var WorkerStreamBridge = class extends Readable {
	consume;
	constructor(consume) {
		super({ highWaterMark: 16384 });
		this.consume = consume;
	}
	_read() {}
	emit(event, ...args) {
		if (event === "data" && Buffer.isBuffer(args[0])) this.consume(args[0].byteLength);
		return super.emit(event, ...args);
	}
};
//#endregion
//#region src/extensions.ts
/** A misbehaving host activation must not wedge the local watcher forever. */
const HOST_ACTIVATION_TIMEOUT_MS = 5e3;
/** The previous Host outlives the hidden-page refresh interval and one timed refresh. */
const RETIRED_GENERATION_TTL_MS = 6e5;
/** Extension teardown is advisory and must never stop watcher progress. */
const HOST_TEARDOWN_TIMEOUT_MS = 2e3;
async function withActivationTimeout(promise, id, signal, timeoutMs) {
	let timer;
	let onAbort;
	try {
		return await Promise.race([
			promise,
			...timeoutMs === void 0 ? [] : [new Promise((_, reject) => {
				timer = setTimeout(() => reject(new MobileExtensionError("host_load_timeout", `extension ${id} activation timed out`, 500)), timeoutMs);
			})],
			new Promise((_, reject) => {
				const abort = () => {
					reject(new MobileExtensionError("host_activation_closed", `extension ${id} activation is closed`, 409));
				};
				if (signal.aborted) abort();
				else {
					onAbort = abort;
					signal.addEventListener("abort", abort, { once: true });
				}
			})
		]);
	} finally {
		if (timer !== void 0) clearTimeout(timer);
		if (onAbort !== void 0) signal.removeEventListener("abort", onAbort);
	}
}
/** A controlled business failure returned by an extension action or route. */
var MobileExtensionError = class extends Error {
	code;
	status;
	constructor(code, message, status = 400) {
		super(message);
		this.code = code;
		this.status = status;
		this.name = "MobileExtensionError";
	}
};
/** Validate user-facing extension text without allowing control characters. */
function text$1(value, field, maximum, required) {
	if (value === void 0 && !required) return void 0;
	if (typeof value !== "string" || required && value.length === 0 || value.length > maximum || /[\u0000-\u001f\u007f]/u.test(value)) throw new MobileExtensionError("invalid_manifest", `${field} is invalid`);
	return value;
}
/** Validate a stable extension id. */
function assertExtensionId(value) {
	if (typeof value !== "string" || !/^[a-z][a-z0-9-]{0,63}$/u.test(value)) throw new MobileExtensionError("invalid_manifest", "extension id is invalid");
	return value;
}
/** Validate a manifest from JSON or a plugin definition. */
function parseExtensionManifest(value) {
	if (value === null || typeof value !== "object" || Array.isArray(value)) throw new MobileExtensionError("invalid_manifest", "extension.json must be an object");
	const record = value;
	if (record.schemaVersion !== 1) throw new MobileExtensionError("invalid_manifest", "unsupported extension schema");
	const id = assertExtensionId(record.id);
	const name = text$1(record.name, "name", 120, true);
	const version = text$1(record.version, "version", 64, true);
	const description = text$1(record.description, "description", 500, false);
	for (const key of Reflect.ownKeys(record)) if (![
		"schemaVersion",
		"id",
		"name",
		"version",
		"description"
	].includes(String(key))) throw new MobileExtensionError("invalid_manifest", "extension.json has unknown fields");
	return Object.freeze({
		schemaVersion: 1,
		id,
		name,
		version,
		...description === void 0 ? {} : { description }
	});
}
function normalizeRelativePath(value, field) {
	if (value.length === 0 || value.includes("\0") || isAbsolute(value)) throw new MobileExtensionError("invalid_extension_path", `${field} is invalid`);
	const normalized = value.replaceAll("\\", "/");
	if (normalized.split("/").some((part) => part === "" || part === "." || part === "..")) throw new MobileExtensionError("invalid_extension_path", `${field} escapes extension directory`);
	return normalized;
}
async function regularFile$3(path, maximum, field) {
	let info;
	try {
		info = await lstat(path);
	} catch (error) {
		if (error.code === "ENOENT") throw new MobileExtensionError("invalid_extension", `${field} is missing`);
		throw error;
	}
	if (!info.isFile() || info.isSymbolicLink() || info.size > maximum) throw new MobileExtensionError("invalid_extension", `${field} must be a regular file within its size limit`);
	return {
		path,
		size: info.size
	};
}
async function containedPath(root, relativePath, maximum, field) {
	const normalized = normalizeRelativePath(relativePath, field);
	const target = resolve(root, normalized);
	const rootReal = await realpath(root);
	const targetReal = await realpath(target);
	const relation = relative(rootReal, targetReal);
	if (relation === "" || relation.startsWith("..") || isAbsolute(relation)) throw new MobileExtensionError("invalid_extension_path", `${field} escapes extension directory`);
	return regularFile$3(targetReal, maximum, field);
}
async function optionalFile(root, name, maximum, field) {
	try {
		return (await containedPath(root, name, maximum, field)).path;
	} catch (error) {
		if (error.code === "ENOENT") return void 0;
		if (error instanceof MobileExtensionError && error.message.includes("is missing")) return void 0;
		throw error;
	}
}
async function optionalBytes(root, name, maximum, field) {
	const path = await optionalFile(root, name, maximum, field);
	return path === void 0 ? void 0 : readFile(path);
}
function assertRealPathWithin(rootReal, targetReal, field) {
	const relation = relative(rootReal, targetReal);
	if (relation === "" || relation.startsWith("..") || isAbsolute(relation)) throw new MobileExtensionError("invalid_extension_path", `${field} escapes extension directory`);
}
async function realExtensionRoot(directory) {
	const root = resolve(directory);
	const info = await lstat(root);
	if (!info.isDirectory() || info.isSymbolicLink()) throw new MobileExtensionError("invalid_extension", "extension directory must be real");
	return realpath(root);
}
async function assetSnapshot(extensionRootReal) {
	const assetsPath = join(extensionRootReal, "assets");
	let assetsInfo;
	try {
		assetsInfo = await lstat(assetsPath);
	} catch (error) {
		if (error.code === "ENOENT") return /* @__PURE__ */ new Map();
		throw error;
	}
	if (!assetsInfo.isDirectory() || assetsInfo.isSymbolicLink()) throw new MobileExtensionError("invalid_extension", "assets must be a real directory");
	const assetsReal = await realpath(assetsPath);
	assertRealPathWithin(extensionRootReal, assetsReal, "assets");
	const snapshots = /* @__PURE__ */ new Map();
	let totalBytes = 0;
	const visit = async (directoryReal, prefix, depth) => {
		if (depth > EXTENSION_LIMITS.assetDepth) throw new MobileExtensionError("invalid_extension", "asset tree exceeds its depth limit");
		assertRealPathWithin(extensionRootReal, directoryReal, "asset directory");
		const handle = await opendir(directoryReal);
		const entries = [];
		try {
			for await (const entry of handle) entries.push(entry);
		} finally {
			await handle.close().catch(() => void 0);
		}
		entries.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
		for (const entry of entries) {
			const path = join(directoryReal, entry.name);
			const info = await lstat(path);
			if (info.isSymbolicLink()) throw new MobileExtensionError("invalid_extension_path", "asset escapes extension directory");
			const targetReal = await realpath(path);
			assertRealPathWithin(extensionRootReal, targetReal, "asset");
			const key = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
			if (info.isDirectory()) {
				await visit(targetReal, key, depth + 1);
				continue;
			}
			if (!info.isFile() || info.size > EXTENSION_LIMITS.asset) throw new MobileExtensionError("invalid_extension", "asset must be a regular file within its size limit");
			const body = await readFile(targetReal);
			totalBytes += body.byteLength;
			if (snapshots.size >= EXTENSION_LIMITS.assetFiles || totalBytes > EXTENSION_LIMITS.assetBytes) throw new MobileExtensionError("invalid_extension", "asset tree exceeds its aggregate limit");
			snapshots.set(key, Object.freeze({
				body,
				digest: createHash("sha256").update(body).digest("hex"),
				name: entry.name
			}));
		}
	};
	await visit(assetsReal, "", 0);
	return snapshots;
}
async function extensionFingerprint(directory) {
	const root = await realExtensionRoot(directory);
	const manifestFile = await regularFile$3(join(root, "extension.json"), EXTENSION_LIMITS.manifest, "extension.json");
	const manifestBody = await readFile(manifestFile.path);
	const manifest = parseExtensionManifest(JSON.parse(manifestBody.toString("utf8")));
	if (manifest.id !== basename(root)) throw new MobileExtensionError("invalid_manifest", "extension id must match its directory name");
	const [host, script, style, assets] = await Promise.all([
		optionalBytes(root, "host.mjs", EXTENSION_LIMITS.script, "host.mjs"),
		optionalBytes(root, "mobile.js", EXTENSION_LIMITS.script, "mobile.js"),
		optionalBytes(root, "mobile.css", EXTENSION_LIMITS.css, "mobile.css"),
		assetSnapshot(root)
	]);
	const digest = createHash("sha256").update(`manifest:${manifestBody.byteLength}:`).update(createHash("sha256").update(manifestBody).digest());
	for (const [name, body] of [
		["host", host],
		["script", script],
		["style", style]
	]) {
		digest.update(`\0${name}:${body?.byteLength ?? -1}:`);
		if (body !== void 0) digest.update(createHash("sha256").update(body).digest());
	}
	for (const [name, asset] of assets) digest.update(`\0asset:${Buffer.byteLength(name)}:${name}:${asset.body.byteLength}:${asset.digest}`);
	return {
		manifest,
		digest: digest.digest("hex"),
		assets,
		...script === void 0 ? {} : { scriptBody: script },
		...style === void 0 ? {} : { styleBody: style }
	};
}
function routeKey(route) {
	const method = route.method.toUpperCase();
	const path = normalizeRoutePath(route.path);
	return `${method} ${route.kind ?? "exact"} ${path}`;
}
function normalizeRoutePath(value) {
	if (typeof value !== "string" || value.length === 0 || value.length > 256 || value.includes("?") || value.includes("#") || value.includes("\\") || value.includes("\0") || /[\u0000-\u001f\u007f]/u.test(value)) throw new MobileExtensionError("invalid_route", "extension route path is invalid");
	const normalizedInput = value.startsWith("/") ? value : `/${value}`;
	if (normalizedInput.split("/").some((part) => part === ".." || part === ".")) throw new MobileExtensionError("invalid_route", "extension route path is invalid");
	return normalizedInput === "/" ? "/" : normalizedInput.replace(/\/+$/u, "");
}
/** Validate and snapshot an optional per-operation timeout override. */
function operationTimeout(value, code) {
	if (value === void 0) return void 0;
	if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 3e5) throw new MobileExtensionError(code, "operation timeoutMs is invalid");
	return value;
}
function validateDefinition(definition) {
	const manifest = parseExtensionManifest({
		schemaVersion: definition.schemaVersion,
		id: definition.id,
		name: definition.name,
		version: definition.version,
		...definition.description === void 0 ? {} : { description: definition.description }
	});
	const actionNames = /* @__PURE__ */ new Set();
	const actions = {};
	for (const [name, action] of Object.entries(definition.actions ?? {})) {
		if (!/^[a-z][a-z0-9-]{0,63}$/u.test(name) || action === null || typeof action !== "object" || typeof action.run !== "function" || actionNames.has(name)) throw new MobileExtensionError("invalid_action", `invalid action ${name}`);
		actionNames.add(name);
		const actionTimeout = operationTimeout(action.timeoutMs, "invalid_action");
		const actionInput = action.input;
		actions[name] = Object.freeze({
			...actionInput === void 0 ? {} : { input: actionInput },
			run: action.run.bind(action),
			...actionTimeout === void 0 ? {} : { timeoutMs: actionTimeout }
		});
	}
	const routeNames = /* @__PURE__ */ new Set();
	const routes = (definition.routes ?? []).map((route) => {
		if (route === null || typeof route !== "object" || typeof route.handle !== "function") throw new MobileExtensionError("invalid_route", "invalid extension route");
		const method = route.method.toUpperCase();
		if (![
			"GET",
			"HEAD",
			"POST",
			"PUT",
			"PATCH",
			"DELETE"
		].includes(method)) throw new MobileExtensionError("invalid_route", "unsupported extension route method");
		const routeTimeout = operationTimeout(route.timeoutMs, "invalid_route");
		const normalized = Object.freeze({
			method,
			path: normalizeRoutePath(route.path),
			...route.kind === void 0 ? {} : { kind: route.kind },
			handle: route.handle.bind(route),
			...routeTimeout === void 0 ? {} : { timeoutMs: routeTimeout }
		});
		const key = routeKey(normalized);
		if (routeNames.has(key)) throw new MobileExtensionError("duplicate_route", `duplicate route ${key}`);
		routeNames.add(key);
		return normalized;
	});
	return Object.freeze({
		...manifest,
		...definition.actions === void 0 ? {} : { actions: Object.freeze(actions) },
		...routes.length === 0 ? {} : { routes: Object.freeze(routes) }
	});
}
function combineSignalLifetime(first, second) {
	if (first.aborted || second.aborted) {
		const aborted = new AbortController();
		aborted.abort(first.aborted ? first.reason : second.reason);
		return {
			signal: aborted.signal,
			cleanup: () => void 0
		};
	}
	const controller = new AbortController();
	const cleanup = () => {
		first.removeEventListener("abort", abortFirst);
		second.removeEventListener("abort", abortSecond);
	};
	const abortFirst = () => {
		cleanup();
		controller.abort(first.reason);
	};
	const abortSecond = () => {
		cleanup();
		controller.abort(second.reason);
	};
	first.addEventListener("abort", abortFirst, { once: true });
	second.addEventListener("abort", abortSecond, { once: true });
	return {
		signal: controller.signal,
		cleanup
	};
}
/** Validate and normalize an action input through either supported schema form. */
function parseActionInput(schema, input) {
	if (schema === void 0) return input;
	if (typeof schema === "function") return schema(input);
	return schema.parse(input) ?? input;
}
/** Host registry and service consumed by both npm plugins and local extensions. */
var MobileAccessService = class extends Service {
	registered = /* @__PURE__ */ new Map();
	local = /* @__PURE__ */ new Map();
	retired = /* @__PURE__ */ new Map();
	failures = /* @__PURE__ */ new Map();
	/** Extensions with caller-detached, still-unresolved operations. */
	abandoned = /* @__PURE__ */ new Map();
	contentListeners = /* @__PURE__ */ new Set();
	contentHash = createHash("sha256").update("").digest("hex");
	localRoot;
	localContext;
	localTimer;
	localRefreshing;
	localRefreshAbort;
	localLifecycle = 0;
	localClosed = true;
	localExecution;
	localExecutionKey;
	workerBudget;
	disposal = /* @__PURE__ */ new Set();
	recoveries = /* @__PURE__ */ new Map();
	constructor(ctx) {
		super(ctx, "mobileAccess");
	}
	/** Register a normal Cordis extension and return an idempotent disposer. */
	registerExtension(definition) {
		const validated = validateDefinition(definition);
		if (this.registered.has(validated.id) || this.local.has(validated.id)) throw new Error(`mobile extension id already registered: ${validated.id}`);
		const dispose = () => {
			if (this.registered.get(validated.id)?.dispose === dispose) {
				this.registered.delete(validated.id);
				this.updateContentHash();
			}
		};
		this.registered.set(validated.id, {
			definition: validated,
			dispose
		});
		this.updateContentHash();
		return dispose;
	}
	/** Aggregate digest covering every registered and active local extension. */
	contentDigest() {
		return this.contentHash;
	}
	/** Subscribe to committed extension generation changes. */
	onContentChanged(listener) {
		this.contentListeners.add(listener);
		return () => {
			this.contentListeners.delete(listener);
		};
	}
	updateContentHash() {
		const parts = [...[...this.registered.values()].map((entry) => entry.definition.id), ...[...this.local.values()].map((active) => `${active.manifest.id}:${active.digest}`)];
		const next = createHash("sha256").update(parts.sort().join("|")).digest("hex");
		if (next === this.contentHash) return;
		this.contentHash = next;
		for (const listener of this.contentListeners) try {
			listener();
		} catch {}
	}
	/** Return the current client-facing manifest, deterministically sorted by id. */
	manifest() {
		const entries = /* @__PURE__ */ new Map();
		for (const { definition } of this.registered.values()) entries.set(definition.id, {
			schemaVersion: 1,
			id: definition.id,
			name: definition.name,
			version: definition.version,
			...definition.description === void 0 ? {} : { description: definition.description }
		});
		for (const active of this.local.values()) entries.set(active.manifest.id, {
			...active.manifest,
			generation: active.digest,
			...active.scriptBody === void 0 ? {} : { scriptUrl: `/mobile-access/extensions/${active.manifest.id}/mobile.js?generation=${active.digest}` },
			...active.styleBody === void 0 ? {} : { styleUrl: `/mobile-access/extensions/${active.manifest.id}/mobile.css?generation=${active.digest}` },
			assetsUrl: `/mobile-access/extensions/${active.manifest.id}/assets/`
		});
		return [...entries.values()].sort((left, right) => left.id.localeCompare(right.id));
	}
	/** Return loaded and failed local extension counts without exposing host errors. */
	status() {
		const unavailable = [...this.local.values()].filter((entry) => entry.worker !== void 0 && !entry.worker.available()).length;
		return Object.freeze({
			loaded: this.registered.size + this.local.size - unavailable,
			failed: this.failures.size + unavailable
		});
	}
	/** Local Host status does not reveal filesystem paths, credentials or extension errors. */
	hostStatus() {
		const limits = resolveHostExecution(this.localExecution?.hostExecution);
		return {
			hosts: [...this.local.values()].map((entry) => ({
				id: entry.manifest.id,
				name: entry.manifest.name,
				mode: entry.worker === void 0 ? "in-process" : "worker",
				state: entry.worker === void 0 || entry.worker.available() ? "ready" : "unavailable",
				generation: entry.digest
			})),
			limits: {
				maxWorkers: limits.maxWorkers,
				workers: this.workerBudget?.current ?? 0
			}
		};
	}
	/** Explicitly replace one unavailable worker without replaying requests or changing its files. */
	recoverExtension(id) {
		assertExtensionId(id);
		const existing = this.recoveries.get(id);
		if (existing !== void 0) return existing;
		const recovering = (async () => {
			if (this.localRefreshing !== void 0) await this.localRefreshing;
			const previous = this.local.get(id);
			if (this.localClosed || previous?.worker === void 0 || this.localContext === void 0) throw new MobileExtensionError("extension_recovery_unavailable", "local worker recovery is unavailable", 409);
			if (previous.worker.available()) throw new MobileExtensionError("extension_host_running", "extension worker is already running", 409);
			await previous.worker.terminate("explicit-recovery");
			const lifecycle = this.localLifecycle;
			const fingerprint = await extensionFingerprint(previous.directory);
			const fresh = await loadLocalExtension(previous.directory, this.localContext, fingerprint, void 0, this.localExecution);
			try {
				const confirmed = await extensionFingerprint(previous.directory);
				if (this.localClosed || this.localLifecycle !== lifecycle || this.local.get(id) !== previous || confirmed.digest !== fingerprint.digest) throw new MobileExtensionError("extension_changed_during_activation", "extension changed during recovery", 409);
			} catch (error) {
				await abortAndDisposeLocal([fresh]);
				throw error;
			}
			this.local.set(id, fresh);
			this.failures.delete(id);
			this.queueDisposal([previous]);
			this.updateContentHash();
		})().finally(() => {
			if (this.recoveries.get(id) === recovering) this.recoveries.delete(id);
		});
		this.recoveries.set(id, recovering);
		return recovering;
	}
	queueDisposal(entries) {
		const pending = abortAndDisposeLocal(entries).finally(() => {
			this.disposal.delete(pending);
		});
		this.disposal.add(pending);
	}
	/** Locate one active extension. */
	extension(id, generation) {
		if (generation !== void 0) {
			const current = this.local.get(id);
			if (current?.digest === generation) return current;
			const previous = this.retired.get(id)?.active;
			return previous?.digest === generation ? previous : void 0;
		}
		return this.local.get(id) ?? this.registered.get(id)?.definition;
	}
	/** Return the active local generation signal for gateway cancellation wiring. */
	signal(id, generation) {
		const extension = this.extension(id, generation);
		return extension !== void 0 && "host" in extension ? extension.controller.signal : void 0;
	}
	/** Read a local client entry after validating that it remains inside its directory. */
	async readClientFile(id, kind, signal, generation) {
		signal?.throwIfAborted();
		const selected = this.extension(id, generation);
		const active = selected !== void 0 && "host" in selected ? selected : void 0;
		if (active === void 0) throw new MobileExtensionError("extension_generation_not_found", "extension generation not found", 404);
		const snapshot = kind === "script" ? active.scriptBody : active.styleBody;
		if (snapshot === void 0) throw new MobileExtensionError("extension_asset_not_found", "extension asset not found", 404);
		const body = Buffer.from(snapshot);
		return {
			body,
			digest: createHash("sha256").update(body).digest("hex")
		};
	}
	/** Read a generation-pinned static asset from its validated snapshot. */
	async readAsset(id, assetPath, signal, generation) {
		signal?.throwIfAborted();
		const selected = this.extension(id, generation);
		const active = selected !== void 0 && "host" in selected ? selected : void 0;
		if (active === void 0) throw new MobileExtensionError("extension_generation_not_found", "extension generation not found", 404);
		const normalized = normalizeRelativePath(assetPath, "asset");
		const asset = active.assets.get(normalized);
		if (asset === void 0) throw new MobileExtensionError("extension_asset_not_found", "extension asset not found", 404);
		return {
			body: Buffer.from(asset.body),
			digest: asset.digest,
			name: asset.name
		};
	}
	/** Reject new dispatches to an extension whose abandoned work is unresolved. */
	requireAdmission(id) {
		if ((this.abandoned.get(id) ?? 0) > 0) throw new MobileExtensionError("extension_busy", `extension ${id} has unresolved abandoned work`, 503);
	}
	/** Account for one operation until its underlying work actually settles. */
	trackOperation(id, operation) {
		operation.settled.then(() => {
			if (operation.detached()) {
				const remaining = (this.abandoned.get(id) ?? 1) - 1;
				if (remaining <= 0) this.abandoned.delete(id);
				else this.abandoned.set(id, remaining);
			}
		}).catch(() => void 0);
	}
	/** Invoke one action after parsing its input and binding the request lifetime. */
	async invoke(id, actionName, input, context, generation) {
		const extension = this.extension(id, generation);
		if (extension === void 0) throw new MobileExtensionError("extension_not_found", "extension not found", 404);
		const action = ("host" in extension ? extension.host : extension).actions?.[actionName];
		if (action === void 0) throw new MobileExtensionError("action_not_found", "action not found", 404);
		if ("host" in extension) extension.controller.signal.throwIfAborted();
		context.signal.throwIfAborted();
		this.requireAdmission(id);
		const external = "host" in extension ? combineSignalLifetime(extension.controller.signal, context.signal) : void 0;
		let operation;
		try {
			operation = startBoundedOperation((signal) => {
				let parsed;
				try {
					parsed = parseActionInput(action.input, input);
				} catch {
					throw new MobileExtensionError("invalid_action_input", "action input is invalid", 400);
				}
				return Promise.resolve(parsed).then((value) => {
					signal.throwIfAborted();
					return action.run({
						...context,
						signal
					}, value);
				}, () => {
					throw new MobileExtensionError("invalid_action_input", "action input is invalid", 400);
				});
			}, {
				external: external?.signal ?? context.signal,
				timeoutMs: action.timeoutMs ?? ("host" in extension && extension.worker !== void 0 ? resolveHostExecution(this.localExecution?.hostExecution).operationTimeoutMs : 3e4),
				timeoutError: () => new MobileExtensionError("extension_action_timeout", `extension ${id} action ${actionName} timed out`, 500),
				onDetach: () => {
					this.abandoned.set(id, (this.abandoned.get(id) ?? 0) + 1);
				}
			});
			this.trackOperation(id, operation);
			return await operation.caller;
		} catch (error) {
			if (error instanceof OperationCancelled) throw error.reason;
			if (error instanceof MobileExtensionError) throw error;
			throw new MobileExtensionError("extension_failed", "extension action failed", 500);
		} finally {
			operation?.release();
			external?.cleanup();
		}
	}
	/** Match one route and invoke it with a generation-bound abort signal. */
	async route(id, method, pathname, request, generation) {
		const extension = this.extension(id, generation);
		if (extension === void 0) throw new MobileExtensionError("extension_not_found", "extension not found", 404);
		const route = ("host" in extension ? extension.host : extension).routes?.find((candidate) => {
			if (candidate.method !== method) return false;
			return (candidate.kind ?? "exact") === "exact" ? candidate.path === pathname : candidate.path === "/" || pathname === candidate.path || pathname.startsWith(`${candidate.path}/`);
		});
		if (route === void 0) throw new MobileExtensionError("route_not_found", "route not found", 404);
		if ("host" in extension) extension.controller.signal.throwIfAborted();
		request.signal.throwIfAborted();
		this.requireAdmission(id);
		const external = "host" in extension ? combineSignalLifetime(extension.controller.signal, request.signal) : void 0;
		let operation;
		let holdForStream = false;
		try {
			operation = startBoundedOperation((signal) => route.handle({
				...request,
				signal
			}), {
				external: external?.signal ?? request.signal,
				timeoutMs: route.timeoutMs ?? ("host" in extension && extension.worker !== void 0 ? resolveHostExecution(this.localExecution?.hostExecution).operationTimeoutMs : 3e4),
				timeoutError: () => new MobileExtensionError("extension_route_timeout", `extension ${id} route ${method} ${pathname} timed out`, 500),
				onDetach: () => {
					this.abandoned.set(id, (this.abandoned.get(id) ?? 0) + 1);
				}
			});
			this.trackOperation(id, operation);
			operation.settled.then(() => {
				disposeLateExtensionResponse(operation?.lateValue());
			}).catch(() => void 0);
			const result = await operation.caller;
			if (result === null || typeof result !== "object" || typeof result.body !== "string" && !(result.body instanceof Uint8Array) && !isReadable(result.body)) throw new MobileExtensionError("invalid_route_response", "extension returned an invalid response", 500);
			if (isReadable(result.body)) {
				holdForStream = true;
				releaseSignalLifetimeWhenStreamSettles(result.body, () => {
					operation?.release();
					external?.cleanup();
				});
			}
			return result;
		} catch (error) {
			if (error instanceof OperationCancelled) throw error.reason;
			if (error instanceof MobileExtensionError) throw error;
			throw new MobileExtensionError("extension_failed", "extension route failed", 500);
		} finally {
			if (!holdForStream) {
				operation?.release();
				external?.cleanup();
			}
		}
	}
	/** Start the local directory watcher; an absent directory is intentionally inert. */
	async startLocal(root, context, options) {
		const targetRoot = resolve(root);
		const limits = resolveHostExecution(options?.hostExecution);
		const executionKey = JSON.stringify({
			limits,
			module: options?.hostExecution?.workerModule
		});
		if (this.localRoot !== void 0 && (resolve(this.localRoot) !== targetRoot || this.localExecutionKey !== executionKey)) await this.stopLocal();
		if (this.localTimer !== void 0) clearInterval(this.localTimer);
		const lifecycle = ++this.localLifecycle;
		this.workerBudget ??= new ExtensionWorkerBudget(limits.maxWorkers);
		this.localRoot = targetRoot;
		this.localContext = context;
		this.localExecution = {
			...options,
			workerBudget: this.workerBudget
		};
		this.localExecutionKey = executionKey;
		this.localClosed = false;
		await mkdir(this.localRoot, { recursive: true });
		if (this.localClosed || this.localLifecycle !== lifecycle || this.localRoot !== targetRoot || this.localContext !== context) return;
		await this.refreshLocal();
		if (this.localClosed || this.localLifecycle !== lifecycle || this.localRoot !== targetRoot || this.localContext !== context) return;
		this.localTimer = setInterval(() => {
			this.refreshLocal();
		}, 2e3);
		this.localTimer.unref();
	}
	/** Stop the watcher and abort every local host generation. */
	async stopLocal() {
		this.localClosed = true;
		const lifecycle = ++this.localLifecycle;
		if (this.localTimer !== void 0) clearInterval(this.localTimer);
		this.localTimer = void 0;
		const refreshing = this.localRefreshing;
		this.localRefreshAbort?.abort();
		const previous = [...this.local.values(), ...[...this.retired.values()].map((entry) => entry.active)];
		this.local.clear();
		for (const entry of this.retired.values()) clearTimeout(entry.timer);
		this.retired.clear();
		this.failures.clear();
		this.updateContentHash();
		await Promise.allSettled([abortAndDisposeLocal(previous), ...refreshing === void 0 ? [] : [refreshing]]);
		if (this.localLifecycle !== lifecycle) return;
		const late = [...this.local.values(), ...[...this.retired.values()].map((entry) => entry.active)];
		this.local.clear();
		for (const entry of this.retired.values()) clearTimeout(entry.timer);
		this.retired.clear();
		this.failures.clear();
		this.updateContentHash();
		await abortAndDisposeLocal(late);
		await Promise.allSettled([...this.disposal, ...this.recoveries.values()]);
		this.workerBudget = void 0;
		if (this.localTimer !== void 0) clearInterval(this.localTimer);
		this.localTimer = void 0;
	}
	/** Refresh all local extensions atomically; failures keep the previous snapshot. */
	refreshLocal() {
		if (this.localRefreshing !== void 0) return this.localRefreshing;
		const controller = new AbortController();
		this.localRefreshAbort = controller;
		const refreshing = this.stageAndCommit(controller.signal).finally(() => {
			if (this.localRefreshing === refreshing) this.localRefreshing = void 0;
			if (this.localRefreshAbort === controller) this.localRefreshAbort = void 0;
		});
		this.localRefreshing = refreshing;
		return refreshing;
	}
	async stageAndCommit(signal) {
		if (this.localClosed || signal.aborted || this.localRoot === void 0 || this.localContext === void 0) return;
		let names = [];
		try {
			const directory = await opendir(this.localRoot);
			try {
				for await (const entry of directory) if (entry.isDirectory() && !entry.isSymbolicLink()) names.push(entry.name);
			} finally {
				await directory.close().catch(() => void 0);
			}
		} catch {
			return;
		}
		names.sort();
		const staged = [];
		const stagedFresh = [];
		let failingName = "local";
		try {
			for (const name of names) {
				signal.throwIfAborted();
				failingName = name;
				const directory = join(this.localRoot, name);
				const fingerprint = await extensionFingerprint(directory);
				const current = this.local.get(fingerprint.manifest.id);
				const retired = this.retired.get(fingerprint.manifest.id)?.active;
				const previous = current?.digest === fingerprint.digest ? current : retired?.digest === fingerprint.digest ? retired : void 0;
				if (previous?.digest === fingerprint.digest) staged.push(previous);
				else {
					const fresh = await loadLocalExtension(directory, this.localContext, fingerprint, signal, this.localExecution);
					try {
						signal.throwIfAborted();
						if ((await extensionFingerprint(directory)).digest !== fingerprint.digest) throw new MobileExtensionError("extension_changed_during_activation", `extension ${fingerprint.manifest.id} changed during activation`, 409);
					} catch (error) {
						await abortAndDisposeLocal([fresh]);
						throw error;
					}
					staged.push(fresh);
					stagedFresh.push(fresh);
				}
			}
			if (this.localClosed || signal.aborted || this.localRoot === void 0 || this.localContext === void 0) {
				await abortAndDisposeLocal(stagedFresh);
				return;
			}
			const duplicate = /* @__PURE__ */ new Set();
			for (const entry of staged) {
				if (duplicate.has(entry.manifest.id) || this.registered.has(entry.manifest.id)) throw new MobileExtensionError("duplicate_extension", `duplicate extension id ${entry.manifest.id}`);
				duplicate.add(entry.manifest.id);
			}
			const previous = [...this.local.values()];
			for (const entry of staged) {
				const retired = this.retired.get(entry.manifest.id);
				if (retired?.active === entry) {
					clearTimeout(retired.timer);
					this.retired.delete(entry.manifest.id);
				}
			}
			const stagedIds = new Set(staged.map((entry) => entry.manifest.id));
			const removed = [];
			for (const entry of previous) {
				if (staged.includes(entry)) continue;
				if (stagedIds.has(entry.manifest.id)) {
					this.retire(entry);
					continue;
				}
				removed.push(entry);
				const retired = this.retired.get(entry.manifest.id);
				if (retired !== void 0) {
					clearTimeout(retired.timer);
					this.retired.delete(entry.manifest.id);
					removed.push(retired.active);
				}
			}
			this.local.clear();
			for (const entry of staged) this.local.set(entry.manifest.id, entry);
			for (const entry of staged) this.failures.delete(entry.manifest.id);
			for (const name of names) this.failures.delete(name);
			for (const failure of this.failures.keys()) if (failure !== "local" && !names.includes(failure)) this.failures.delete(failure);
			this.failures.delete("local");
			if (removed.length > 0) this.queueDisposal(removed);
			this.updateContentHash();
		} catch (error) {
			await abortAndDisposeLocal(stagedFresh);
			if (this.localClosed || signal.aborted) return;
			const message = error instanceof Error ? error.message : String(error);
			const changedFailure = this.failures.get(failingName) !== message;
			this.failures.set(failingName, message);
			if (changedFailure && error instanceof MobileExtensionError && error.code === "extension_worker_heap_override") this.ctx.logger.warn("local extension worker refused: %s", error.message);
			if (!(error instanceof MobileExtensionError)) this.ctx.logger.warn(error instanceof Error ? error : new Error(String(error)));
		}
	}
	retire(active) {
		const previous = this.retired.get(active.manifest.id);
		if (previous?.active === active) return;
		if (previous !== void 0) {
			clearTimeout(previous.timer);
			this.retired.delete(active.manifest.id);
			this.queueDisposal([previous.active]);
		}
		const timer = setTimeout(() => {
			if (this.retired.get(active.manifest.id)?.active !== active) return;
			this.retired.delete(active.manifest.id);
			this.queueDisposal([active]);
		}, RETIRED_GENERATION_TTL_MS);
		timer.unref();
		this.retired.set(active.manifest.id, {
			active,
			timer
		});
	}
};
function isReadable(value) {
	return value !== null && typeof value === "object" && typeof value.pipe === "function";
}
/** Destroy a route response that arrived after its caller detached; must never throw or emit unhandled stream errors. */
function disposeLateExtensionResponse(value) {
	try {
		if (value === null || typeof value !== "object") return;
		const body = value.body;
		if (!isReadable(body) || typeof body.once !== "function" || typeof body.destroy !== "function") return;
		body.once("error", () => void 0);
		body.destroy();
	} catch {}
}
function releaseSignalLifetimeWhenStreamSettles(stream, cleanup) {
	let stopObserving;
	stopObserving = finished(stream, () => {
		stopObserving?.();
		cleanup();
	});
}
function invokeCleanups(cleanups) {
	const pending = [];
	for (const cleanup of [...cleanups].reverse()) try {
		pending.push(Promise.resolve(cleanup()));
	} catch {}
	return pending;
}
async function settleBounded(pending, timeoutMs) {
	if (pending.length === 0) return;
	let timer;
	await Promise.race([Promise.allSettled(pending), new Promise((resolveTimeout) => {
		timer = setTimeout(resolveTimeout, timeoutMs);
	})]);
	if (timer !== void 0) clearTimeout(timer);
}
/** Sentinel distinguishing caller detachment (deadline or external cancel) from a host error. */
var OperationCancelled = class {
	reason;
	constructor(reason) {
		this.reason = reason;
	}
};
function startBoundedOperation(start, options) {
	const deadline = new AbortController();
	const combined = options.external === void 0 ? {
		signal: deadline.signal,
		cleanup: () => void 0
	} : combineSignalLifetime(options.external, deadline.signal);
	let detached = false;
	let workState;
	let lateFulfilled;
	let notifySettled;
	let callerTimer;
	let onExternal;
	const settled = new Promise((resolve) => {
		notifySettled = resolve;
	});
	const detach = (reject, reason) => {
		if (detached || workState !== void 0) return;
		detached = true;
		if (callerTimer !== void 0) clearTimeout(callerTimer);
		if (onExternal !== void 0) options.external?.removeEventListener("abort", onExternal);
		options.onDetach?.();
		deadline.abort(reason);
		reject(new OperationCancelled(reason));
	};
	const caller = new Promise((resolve, reject) => {
		callerTimer = setTimeout(() => detach(reject, options.timeoutError()), options.timeoutMs);
		onExternal = () => {
			detach(reject, combined.signal.reason);
		};
		options.external?.addEventListener("abort", onExternal, { once: true });
		(async () => {
			try {
				const value = await start(combined.signal);
				workState = "fulfilled";
				if (callerTimer !== void 0) clearTimeout(callerTimer);
				if (onExternal !== void 0) options.external?.removeEventListener("abort", onExternal);
				if (detached) combined.cleanup();
				if (detached) lateFulfilled = value;
				else resolve(value);
				notifySettled?.();
			} catch (error) {
				workState = "rejected";
				if (callerTimer !== void 0) clearTimeout(callerTimer);
				if (onExternal !== void 0) options.external?.removeEventListener("abort", onExternal);
				if (detached) combined.cleanup();
				if (!detached) reject(error);
				notifySettled?.();
			}
		})();
	});
	let released = false;
	return {
		caller,
		settled,
		detached: () => detached,
		lateValue: () => detached && workState === "fulfilled" ? lateFulfilled : void 0,
		release: () => {
			if (!released) {
				released = true;
				combined.cleanup();
			}
		}
	};
}
async function abortAndDisposeLocal(entries) {
	const pending = [];
	for (const entry of entries) {
		entry.controller.abort();
		pending.push(...invokeCleanups(entry.cleanups));
	}
	await settleBounded(pending, HOST_TEARDOWN_TIMEOUT_MS);
	await Promise.all(entries.flatMap((entry) => entry.worker === void 0 ? [] : [entry.worker.dispose()]));
}
async function loadLocalExtension(directory, context, known, parentSignal, execution) {
	const root = await realExtensionRoot(directory);
	const manifestFile = await regularFile$3(join(root, "extension.json"), EXTENSION_LIMITS.manifest, "extension.json");
	const manifest = known?.manifest ?? parseExtensionManifest(JSON.parse(await readFile(manifestFile.path, "utf8")));
	if (manifest.id !== basename(root)) throw new MobileExtensionError("invalid_manifest", "extension id must match its directory name");
	const scriptBody = known === void 0 ? await optionalFile(root, "mobile.js", EXTENSION_LIMITS.script, "mobile.js").then((path) => path === void 0 ? void 0 : readFile(path)) : known.scriptBody;
	const styleBody = known === void 0 ? await optionalFile(root, "mobile.css", EXTENSION_LIMITS.css, "mobile.css").then((path) => path === void 0 ? void 0 : readFile(path)) : known.styleBody;
	const assets = known?.assets ?? await assetSnapshot(root);
	const hostFile = await optionalFile(root, "host.mjs", EXTENSION_LIMITS.script, "host.mjs");
	const controller = new AbortController();
	const actions = {};
	const routes = [];
	const cleanups = [];
	const pendingEffects = [];
	let activationOpen = true;
	const onParentAbort = () => {
		controller.abort(parentSignal?.reason);
	};
	if (parentSignal?.aborted === true) onParentAbort();
	else parentSignal?.addEventListener("abort", onParentAbort, { once: true });
	const ensureActivationOpen = () => {
		if (!activationOpen || controller.signal.aborted) throw new MobileExtensionError("host_activation_closed", `extension ${manifest.id} activation is closed`, 409);
	};
	const api = {
		manifest,
		context,
		schema: z,
		signal: controller.signal,
		action(name, spec) {
			ensureActivationOpen();
			if (actions[name] !== void 0) throw new MobileExtensionError("duplicate_action", `duplicate action ${name}`);
			actions[name] = spec;
		},
		route(spec) {
			ensureActivationOpen();
			routes.push(spec);
		},
		effect(setup) {
			ensureActivationOpen();
			const result = setup();
			if (result instanceof Promise) pendingEffects.push(result.then(async (cleanup) => {
				if (typeof cleanup !== "function") return;
				if (activationOpen) cleanups.push(cleanup);
				else await cleanup();
			}));
			else if (typeof result === "function") {
				if (activationOpen) cleanups.push(result);
				else Promise.resolve(result()).catch(() => void 0);
			}
		}
	};
	try {
		const limits = resolveHostExecution(execution?.hostExecution);
		const worker = limits.mode === "worker" && (limits.extensions === void 0 || limits.extensions.includes(manifest.id)) && hostFile !== void 0 ? new ExtensionWorkerHost({
			workerModule: execution?.hostExecution?.workerModule ?? defaultExtensionWorkerModule(),
			hostFile,
			manifest,
			generation: known?.digest ?? createHash("sha256").update(manifest.id).digest("hex"),
			logger: workerLoggerAdapter(context),
			limits,
			...execution?.workerBudget === void 0 ? {} : { budget: execution.workerBudget },
			onUnavailable: (error) => {
				controller.abort(error);
			}
		}) : void 0;
		let host;
		if (worker !== void 0) {
			try {
				await withActivationTimeout(worker.activate(), manifest.id, controller.signal, void 0);
			} catch (error) {
				await worker.terminate("activation-failed");
				throw error;
			}
			const proxyActions = {};
			for (const metadata of worker.actionMetadata()) proxyActions[metadata.name] = {
				...metadata.timeoutMs === void 0 ? {} : { timeoutMs: metadata.timeoutMs },
				run: (actionContext, input) => worker.invokeExecution(metadata.name, input, actionContext)
			};
			const proxyRoutes = worker.routeMetadata().map((metadata, index) => ({
				method: metadata.method,
				path: metadata.path,
				...metadata.kind === void 0 ? {} : { kind: metadata.kind },
				...metadata.timeoutMs === void 0 ? {} : { timeoutMs: metadata.timeoutMs },
				handle: (request) => worker.handleRouteExecution(index, request)
			}));
			try {
				host = validateDefinition({
					...manifest,
					...Object.keys(proxyActions).length === 0 ? {} : { actions: proxyActions },
					...proxyRoutes.length === 0 ? {} : { routes: proxyRoutes }
				});
			} catch (error) {
				await worker.terminate("definition-invalid");
				throw error;
			}
		} else {
			const activate = async () => {
				controller.signal.throwIfAborted();
				if (hostFile !== void 0) {
					const digest = createHash("sha256").update(await readFile(hostFile)).digest("hex");
					controller.signal.throwIfAborted();
					let imported;
					try {
						imported = await import(`${pathToFileURL(hostFile).href}?dsh_generation=${digest}`);
					} catch {
						throw new MobileExtensionError("host_load_failed", `could not load ${manifest.id}/host.mjs`, 500);
					}
					controller.signal.throwIfAborted();
					if (imported.default !== void 0) await imported.default(api);
				}
				await Promise.all(pendingEffects);
			};
			await withActivationTimeout(activate(), manifest.id, controller.signal, HOST_ACTIVATION_TIMEOUT_MS);
			host = validateDefinition({
				...manifest,
				actions,
				routes
			});
		}
		activationOpen = false;
		const digest = known?.digest ?? createHash("sha256").update(manifest.id).digest("hex");
		return Object.freeze({
			manifest,
			directory: root,
			...scriptBody === void 0 ? {} : { scriptBody },
			...styleBody === void 0 ? {} : { styleBody },
			assets,
			host,
			controller,
			cleanups: Object.freeze(cleanups),
			digest,
			...worker === void 0 ? {} : { worker }
		});
	} catch (error) {
		activationOpen = false;
		controller.abort();
		const cleanupPromises = invokeCleanups(cleanups.splice(0));
		await settleBounded([...pendingEffects, ...cleanupPromises], HOST_TEARDOWN_TIMEOUT_MS);
		throw error;
	} finally {
		parentSignal?.removeEventListener("abort", onParentAbort);
	}
}
/** Forward the worker's logger-only context adapter into the plugin logger. */
function workerLoggerAdapter(context) {
	return {
		debug: (...args) => {
			context.logger.debug(...args);
		},
		info: (...args) => {
			context.logger.info(...args);
		},
		warn: (...args) => {
			context.logger.warn(...args);
		},
		error: (...args) => {
			context.logger.error(...args);
		}
	};
}
/** Construct the service in a Cordis plugin without importing DSH internals. */
function createMobileAccessService(ctx) {
	return new MobileAccessService(ctx);
}
//#endregion
//#region src/auth-pages.ts
const COPY = {
	en: {
		lang: "en",
		pairTitle: "Pair dsh-yuyuan-m access",
		pairHeading: "Pair this device",
		pairingCode: "Pairing code",
		deviceName: "Device name",
		pair: "Pair",
		pairing: "Pairing…",
		pairingCodeHint: "Use the 43-character pairing code shown on the computer.",
		invalidPairingCode: "Enter the 43-character pairing code from the current pairing window on the computer.",
		appKeyNotCode: "This is an app key. Paste it into the Apple app, or use the browser pairing code here on this page.",
		pairFailed: "Pairing failed. Check the code or generate a new one on the computer.",
		pairingExpired: "The pairing code is invalid or has expired. Generate a new code on the computer and try again.",
		pairingLimited: "Too many pairing attempts. Wait a moment and try again.",
		deviceLimit: "The paired-device limit has been reached. Remove an unused device and generate a new pairing code on the computer.",
		unavailable: "The computer is unavailable. Check the connection and try again.",
		reconnectTitle: "Reconnect dsh-yuyuan-m access",
		reconnectHeading: "Reconnect this device",
		restoring: "Restoring the secure Session…",
		noLongerPaired: "This device is no longer paired. Open pairing on the computer, then pair it again.",
		openPairing: "Open pairing",
		pairClosedTitle: "Pairing not open",
		pairClosedText: "On the computer, open Apple access and tap \"Generate and copy key\", then reload this page."
	},
	zh: {
		lang: "zh-CN",
		pairTitle: "配对 Apple 版访问",
		pairHeading: "配对此设备",
		pairingCode: "配对码",
		deviceName: "设备名称",
		pair: "配对",
		pairing: "正在配对…",
		pairingCodeHint: "请输入电脑端显示的 43 位配对码。",
		invalidPairingCode: "请输入电脑端当前配对窗口中的 43 位配对码。",
		appKeyNotCode: "这是 App 密钥。请粘贴到 Apple 端 App，或直接在本页输入浏览器配对码。",
		pairFailed: "配对失败，请检查输入或在电脑端重新生成配对码。",
		pairingExpired: "配对码无效或已过期，请在电脑端重新生成后重试。",
		pairingLimited: "配对尝试过于频繁，请稍后再试。",
		deviceLimit: "已达到配对设备上限，请在电脑端移除不需要的设备后重新生成配对码。",
		unavailable: "电脑当前不可用，请检查连接后重试。",
		reconnectTitle: "重新连接 Apple 版访问",
		reconnectHeading: "重新连接此设备",
		restoring: "正在恢复安全会话…",
		noLongerPaired: "此设备已不在配对列表中。请在电脑端打开配对，然后重新配对。",
		openPairing: "打开配对页面",
		pairClosedTitle: "配对窗口未开启",
		pairClosedText: "请在电脑端打开 Apple 端访问，点\"生成并复制密钥\"，再回到本页刷新。"
	},
	it: {
		lang: "it-IT",
		pairTitle: "Abbina accesso dsh-yuyuan-m",
		pairHeading: "Abbina questo dispositivo",
		pairingCode: "Codice di abbinamento",
		deviceName: "Nome dispositivo",
		pair: "Abbina",
		pairing: "Abbinamento…",
		pairingCodeHint: "Usa il codice di abbinamento di 43 caratteri mostrato sul computer.",
		invalidPairingCode: "Inserisci il codice di 43 caratteri dalla finestra di abbinamento attuale sul computer.",
		appKeyNotCode: "Questa è una chiave app. Incollala nell’app Apple oppure usa qui il codice di abbinamento del browser.",
		pairFailed: "Abbinamento non riuscito. Controlla il codice o generane uno nuovo sul computer.",
		pairingExpired: "Il codice non è valido o è scaduto. Genera un nuovo codice sul computer e riprova.",
		pairingLimited: "Troppi tentativi di abbinamento. Attendi un momento e riprova.",
		deviceLimit: "È stato raggiunto il limite di dispositivi abbinati. Rimuovi un dispositivo inutilizzato e genera un nuovo codice sul computer.",
		unavailable: "Il computer non è disponibile. Controlla la connessione e riprova.",
		reconnectTitle: "Riconnetti accesso dsh-yuyuan-m",
		reconnectHeading: "Riconnetti questo dispositivo",
		restoring: "Ripristino della sessione sicura…",
		noLongerPaired: "Questo dispositivo non è più abbinato. Apri l’abbinamento sul computer e ripeti la procedura.",
		openPairing: "Apri abbinamento",
		pairClosedTitle: "Abbinamento non aperto",
		pairClosedText: "Sul computer apri Accesso Apple e premi \"Genera e copia chiave\", poi ricarica questa pagina."
	}
};
/** Choose Chinese, Italian, or English from an HTTP Accept-Language header. */
function resolveAuthPageLocale(header) {
	const values = header?.split(",").map((value, index) => {
		const [language, ...parameters] = value.split(";");
		const quality = parameters.find((parameter) => parameter.trim().toLowerCase().startsWith("q="));
		const parsedQuality = quality === void 0 ? 1 : Number(quality.trim().slice(2));
		return {
			language: language?.trim().toLowerCase() ?? "",
			quality: Number.isFinite(parsedQuality) ? Math.max(0, Math.min(1, parsedQuality)) : 0,
			index
		};
	}).filter((value) => value.quality > 0).sort((left, right) => right.quality - left.quality || left.index - right.index).map((value) => value.language) ?? [];
	for (const value of values) {
		if (value.startsWith("zh")) return "zh";
		if (value.startsWith("it")) return "it";
		if (value.startsWith("en")) return "en";
	}
	return "en";
}
/** Shared Apple-style sheet styles for pairing and reauth pages. */
const SHEET_CSS = `
input,textarea{font-size:16px}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
html,body{margin:0;padding:0}
body{min-height:100vh;min-height:100dvh;display:flex;align-items:center;justify-content:center;
padding:calc(20px + env(safe-area-inset-top)) 20px calc(20px + env(safe-area-inset-bottom));
font:15px/1.5 -apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC",system-ui,sans-serif;
background:linear-gradient(160deg,#eef2f7 0%,#dde6f0 100%);color:#1c2430}
.sheet{width:100%;max-width:380px;background:#fff;border-radius:22px;padding:28px 24px 24px;
box-shadow:0 12px 40px rgba(30,50,90,.12)}
.badge{width:52px;height:52px;border-radius:16px;margin:0 auto 14px;display:flex;align-items:center;justify-content:center;
background:linear-gradient(135deg,#5b8def,#7c6cf0);color:#fff;font-size:26px}
h1{margin:0 0 6px;font-size:20px;font-weight:700;text-align:center;letter-spacing:.2px}
.sub{margin:0 0 20px;text-align:center;color:#6b7686;font-size:13px}
label{display:block;margin:14px 0 4px;font-size:12px;font-weight:600;color:#5a6573}
input{width:100%;min-height:48px;padding:10px 12px;font-size:16px;border:1.5px solid #d8dee7;border-radius:12px;
background:#f7f9fc;color:#1c2430;outline:none;transition:border-color .15s,background .15s}
input:focus{border-color:#5b8def;background:#fff}
input[aria-invalid="true"]{border-color:#e5484d;background:#fff5f5}
.hint{margin:6px 0 0;font-size:11.5px;color:#8a94a3;line-height:1.45}
button{width:100%;min-height:50px;margin-top:20px;border:0;border-radius:13px;font-size:16px;font-weight:600;
background:linear-gradient(135deg,#4f7cf0,#6c5ce7);color:#fff;cursor:pointer}
button:disabled{opacity:.6;cursor:default}
.status{margin:12px 0 0;min-height:20px;font-size:13px;text-align:center;color:#4f7cf0}
.status.err{color:#e5484d}
a.link{display:block;margin-top:14px;text-align:center;color:#4f7cf0;text-decoration:none;font-size:14px}
.spinner{width:22px;height:22px;border:2.5px solid #d8dee7;border-top-color:#5b8def;border-radius:50%;
margin:18px auto 8px;animation:spin .8s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
`;
/** Render the browser pairing form without reflecting request data into HTML. */
function renderPairPage(locale) {
	const copy = COPY[locale];
	return `<!doctype html>
<html lang="${copy.lang}">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${copy.pairTitle}</title>
<style>input,textarea{font-size:16px}</style>
<style>${SHEET_CSS}</style>
<main class="sheet">
  <div class="badge"><svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2L3 14h7l-1 8 10-12h-7l1-8z"/></svg></div>
  <h1>${copy.pairHeading}</h1>
  <p class="sub">驭元主机 · dsh-yuyuan-m</p>
  <form id="pair-form">
    <label>${copy.pairingCode}
      <input id="pair-token" autocomplete="one-time-code" autocapitalize="off" spellcheck="false" aria-describedby="pair-token-hint pair-status" required>
    </label>
    <p class="hint" id="pair-token-hint">${copy.pairingCodeHint}</p>
    <label>${copy.deviceName}
      <input id="device-label" maxlength="64" autocomplete="off" placeholder="iPhone">
    </label>
    <button type="submit">${copy.pair}</button>
    <output class="status" id="pair-status" aria-live="polite"></output>
  </form>
</main>
<script src="/mobile-access/pair.js" defer><\/script>
`;
}
/** Render the pairing form script with locale-owned status messages. */
function renderPairScript(locale) {
	const copy = COPY[locale];
	return `(() => {
  const form = document.getElementById('pair-form')
  const token = document.getElementById('pair-token')
  const label = document.getElementById('device-label')
  const status = document.getElementById('pair-status')
  const submit = form.querySelector('button[type="submit"]')
  let submitting = false
  const fragment = new URLSearchParams(location.hash.slice(1))
  const supplied = fragment.get('token')
  history.replaceState(null, '', location.pathname)
  if (supplied) token.value = supplied
  token.addEventListener('input', () => {
    token.removeAttribute('aria-invalid')
    if (!submitting) status.value = ''
  })
  form.addEventListener('submit', async (event) => {
    event.preventDefault()
    if (submitting) return
    const code = token.value.trim()
    token.removeAttribute('aria-invalid')
    if (/^dsh[12]\\./u.test(code) || !/^[A-Za-z0-9_-]{43}$/u.test(code)) {
      status.value = /^dsh[12]\\./u.test(code)
        ? ${JSON.stringify(copy.appKeyNotCode)} : ${JSON.stringify(copy.invalidPairingCode)}
      token.setAttribute('aria-invalid', 'true')
      token.focus()
      return
    }
    submitting = true
    submit.disabled = true
    status.value = ${JSON.stringify(copy.pairing)}
    try {
      const response = await fetch('/mobile-access/auth/pair', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: code, label: label.value || undefined }),
      })
      if (!response.ok) {
        if (token.value.trim() !== code) { status.value = ''; return }
        status.value = response.status === 401 ? ${JSON.stringify(copy.pairingExpired)}
          : response.status === 429 ? ${JSON.stringify(copy.pairingLimited)}
          : response.status === 409 ? ${JSON.stringify(copy.deviceLimit)}
          : response.status >= 500 ? ${JSON.stringify(copy.unavailable)}
          : ${JSON.stringify(copy.pairFailed)}
        if (response.status === 401) token.setAttribute('aria-invalid', 'true')
        return
      }
      location.replace('/')
    } catch {
      status.value = token.value.trim() === code ? ${JSON.stringify(copy.unavailable)} : ''
    } finally {
      submitting = false
      submit.disabled = false
    }
  })
})()
`;
}
/** Render the browser reauthentication page. */
function renderLoginPage(locale) {
	const copy = COPY[locale];
	return `<!doctype html>
<html lang="${copy.lang}">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${copy.reconnectTitle}</title>
<style>${SHEET_CSS}</style>
<main class="sheet">
  <div class="badge"><svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2l8 4v6c0 5-3.5 8.5-8 10-4.5-1.5-8-5-8-10V6l8-4z"/><path d="M9 12l2 2 4-4"/></svg></div>
  <h1>${copy.reconnectHeading}</h1>
  <p class="sub">驭元主机 · dsh-yuyuan-m</p>
  <div class="spinner" id="login-spinner"></div>
  <p class="status" id="login-progress" aria-live="polite">${copy.restoring}</p>
  <section id="login-failed" hidden>
    <p class="sub">${copy.noLongerPaired}</p>
    <a class="link" href="/mobile-access/pair">${copy.openPairing}</a>
  </section>
</main>
<script src="/mobile-access/login.js" defer><\/script>
`;
}
/** Render the closed-pairing page (computer has not opened a pairing window). */
function renderPairClosedPage(locale) {
	const copy = COPY[locale];
	return `<!doctype html>
<html lang="${copy.lang}">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${copy.pairClosedTitle}</title>
<style>${SHEET_CSS}</style>
<main class="sheet">
  <div class="badge"><svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 8v5"/><circle cx="12" cy="16" r="0.5" fill="#fff"/></svg></div>
  <h1>${copy.pairClosedTitle}</h1>
  <p class="sub">${copy.pairClosedText}</p>
  <button onclick="location.reload()">${copy.pair}</button>
</main>
`;
}
/** Render the reauthentication script with locale-owned failure text. */
function renderLoginScript(locale) {
	const copy = COPY[locale];
	return `(() => {
  const candidate = new URL(location.href).searchParams.get('return')
  let returnPath = '/'
  if (candidate && candidate.startsWith('/')) {
    try {
      const resolved = new URL(candidate, location.origin)
      const pathname = decodeURIComponent(resolved.pathname)
      if (resolved.origin === location.origin && pathname !== '/mobile-access'
        && !pathname.startsWith('/mobile-access/') && !pathname.includes('\\\\')) {
        returnPath = resolved.pathname + resolved.search + resolved.hash
      }
    } catch {
      // Malformed untrusted return targets keep the safe root default.
    }
  }
  fetch('/mobile-access/auth/renew', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  }).then((response) => {
    if (response.ok) {
      location.replace(returnPath)
      return
    }
    document.getElementById('login-spinner').hidden = true
    document.getElementById('login-progress').hidden = true
    document.getElementById('login-failed').hidden = false
  }).catch(() => {
    document.getElementById('login-spinner').hidden = true
    document.getElementById('login-progress').textContent = ${JSON.stringify(copy.unavailable)}
  })
})()
`;
}
//#endregion
//#region src/gateway.ts
const MAX_CONTROL_BODY_BYTES = 16384;
const MAX_HEADER_BYTES = 16384;
const DISCOVERY_QUERY = Buffer.from("DSH_MOBILE_DISCOVER_V1", "ascii");
const DISCOVERY_PROTOCOL = 1;
const DISCOVERY_INTERVAL_MS = 3e3;
const MDNS_SERVICE_TYPE = "dsh-mobile";
const MOBILE_LAYOUT_MODULE = "@deepseek-ai/dsh-client-ui-layout";
const MOBILE_LAYOUT_PATH = `${AUTH_PREFIX}/mobile-layout.js`;
const MOBILE_BOOT_BATCH_PREFIX = `${AUTH_PREFIX}/mobile-boot/`;
const MAX_MOBILE_BOOT_BATCH_BYTES = 33554432;
const MAX_MOBILE_BOOT_ENTRY_BYTES = 8388608;
/**
* Per-merged-batch byte budget. One upstream application batch can carry dozens
* of client bundles whose combined size exceeds the hard batch cap; the layout
* batch is therefore chunked into multiple merged batches, each kept safely
* below {@link MAX_MOBILE_BOOT_BATCH_BYTES} so assembly can never reject it.
*/
const MOBILE_BOOT_CHUNK_BYTES = 16777216;
/** Bytes the assembly emits after each entry (`body` plus `\n;\n`). */
const MOBILE_BOOT_SEPARATOR_BYTES = 3;
/** Freshness window for cached upstream bundle byte sizes. */
const MOBILE_BOOT_SIZE_CACHE_TTL_MS = 3e4;
/** Marker header distinguishing size probes from ordinary proxied bundle fetches. */
const MOBILE_BOOT_SIZE_PROBE_HEADER = "x-dsh-mobile-size-probe";
const MAX_MOBILE_BOOT_BATCHES = 8;
const MOBILE_BOOT_UPSTREAM_ATTEMPTS = 4;
const MOBILE_BOOT_RETRY_DELAY_MS = 150;
function upstreamPluginBundleUrl(source, upstreamOrigin) {
	if (!source.startsWith("/plugins/") && !source.startsWith("plugins/") || source.includes("#")) return void 0;
	try {
		const target = new URL(source, new URL("/", upstreamOrigin));
		if (target.origin !== upstreamOrigin.origin || !target.pathname.startsWith("/plugins/")) return void 0;
		return target;
	} catch {
		return;
	}
}
const TRANSIENT_UPSTREAM_ERROR_CODES = /* @__PURE__ */ new Set([
	"EAI_AGAIN",
	"ECONNABORTED",
	"ECONNREFUSED",
	"ECONNRESET",
	"EPIPE",
	"EHOSTUNREACH",
	"ENETDOWN",
	"ENETRESET",
	"ENETUNREACH",
	"ETIMEDOUT",
	"ERR_STREAM_PREMATURE_CLOSE"
]);
const UPSTREAM_AUTH_REFRESH_MARGIN_MS = 6e4;
const UPSTREAM_COOKIE_PAIR = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+=[\x21-\x3A\x3C-\x7E]*$/u;
const CUSTOM_STYLE_FALLBACK = "/* Add mobile overrides in the DSH home mobile-access/mobile.css file. */\n";
const CUSTOM_SCRIPT_FALLBACK = "window.dshMobile?.register(() => undefined)\n";
const EXTENSION_CHANGE_POLL_MS = 2e3;
const EXTENSION_EVENT_HEARTBEAT_MS = 15e3;
const MOBILE_CLIENT_MODULE = "dsh-mobile";
const CONNECTION_MODULE = "@deepseek-ai/dsh-client-connection";
const RUNTIME_MODULE = "@deepseek-ai/dsh-client-runtime";
const RENDERER_MODULE = "@deepseek-ai/dsh-client-ui-renderer";
const SIDEBAR_MODULE = "@deepseek-ai/dsh-client-ui-sidebar";
const SETTINGS_MODULE = "@deepseek-ai/dsh-client-ui-settings";
const API_GATEWAY_MODULE = "@deepseek-ai/dsh-api-gateway";
const API_REMOTES_MODULE = "@deepseek-ai/dsh-api-remotes";
const MOBILE_BOOT_CORE_MODULES = /* @__PURE__ */ new Set([
	MOBILE_CLIENT_MODULE,
	MOBILE_LAYOUT_MODULE,
	CONNECTION_MODULE,
	RUNTIME_MODULE,
	RENDERER_MODULE,
	SIDEBAR_MODULE,
	SETTINGS_MODULE,
	API_GATEWAY_MODULE,
	API_REMOTES_MODULE
]);
const MOBILE_LAYOUT_DEPENDENCY_PROFILES = Object.freeze([Object.freeze({
	slots: RUNTIME_MODULE,
	dependencies: Object.freeze([RUNTIME_MODULE, "@deepseek-ai/dsh-client-ui-theme"])
}), Object.freeze({
	slots: RENDERER_MODULE,
	dependencies: Object.freeze([
		"@deepseek-ai/dsh-client-locale",
		RENDERER_MODULE,
		"@deepseek-ai/dsh-client-ui-session",
		"@deepseek-ai/dsh-client-ui-theme"
	])
})]);
function mobileCsrfFetchBootstrap(cookieName) {
	return `(()=>{const nativeFetch=window.fetch.bind(window);window.fetch=(input,init)=>{const source=input instanceof Request?input:undefined;const method=String(init?.method??source?.method??'GET').toUpperCase();if(method==='GET'||method==='HEAD')return nativeFetch(input,init);const raw=typeof input==='string'?input:input instanceof URL?input.href:source?.url;if(raw===undefined||new URL(raw,location.href).origin!==location.origin)return nativeFetch(input,init);const headers=new Headers(init?.headers??source?.headers);if(!headers.has(${JSON.stringify(CSRF_HEADER)})){const prefix=${JSON.stringify(`${cookieName}=`)};const values=[...new Set(document.cookie.split(';').map(value=>value.trim()).filter(value=>value.startsWith(prefix)).map(value=>value.slice(prefix.length)))];if(values.length===1)headers.set(${JSON.stringify(CSRF_HEADER)},values[0])}return nativeFetch(input,{...init,headers})};})();`;
}
const MOBILE_AUTHENTICATED_TRANSPORT_BOOTSTRAP = `(()=>{if(window.__DSH_TRANSPORT__!==undefined)throw new Error('dsh-yuyuan-m cannot replace an existing transport override');window.__DSH_TRANSPORT__={fetch:(input,init)=>window.fetch(input,init),ownsHost:true},window.__DSH_FILE_UPLOAD__={fetch:(input,init)=>window.fetch(input,init)}})();`;
/** Use this page's gateway health, rather than OS internet validation, for DSH reconnects. */
const MOBILE_GATEWAY_REACHABILITY_BOOTSTRAP = `(()=>{
  const view=globalThis;
  const port=view.navigator;
  const nativeFetch=typeof view.fetch==='function'?view.fetch.bind(view):undefined;
  let reachable=true;
  let checking=false;
  let replaying=false;
  let disposed=false;
  let epoch=0;
  let retryTimer;
  let activeController;
  const clearRetry=()=>{if(retryTimer!==undefined){view.clearTimeout(retryTimer);retryTimer=undefined}};
  const scheduleRetry=()=>{if(!disposed&&!reachable&&retryTimer===undefined){retryTimer=view.setTimeout(()=>{retryTimer=undefined;check()},5000)}};
  const check=()=>{
    if(checking||disposed||nativeFetch===undefined)return;
    checking=true;
    const current=++epoch;
    const controller=new AbortController();
    activeController=controller;
    const timer=view.setTimeout(()=>controller.abort(),2000);
    void nativeFetch('/mobile-access/health',{cache:'no-store',credentials:'same-origin',signal:controller.signal})
      .then(response=>response.ok,()=>false)
      .then(ok=>{
        if(disposed||current!==epoch)return;
        if(ok){
          const wasOffline=!reachable;
          reachable=true;
          clearRetry();
          if(wasOffline)view.dispatchEvent(new Event('online'));
          return;
        }
        const wasOnline=reachable;
        reachable=false;
        if(wasOnline){
          replaying=true;
          try{view.dispatchEvent(new Event('offline'))}finally{replaying=false}
        }
        scheduleRetry();
      })
      .finally(()=>{view.clearTimeout(timer);activeController=undefined;checking=false});
  };
  if(port!==undefined&&typeof Object.defineProperty==='function'){
    try{Object.defineProperty(port,'onLine',{configurable:true,get:()=>reachable})}catch{/* A frozen navigator retains its native value. */}
  }
  if(typeof view.addEventListener==='function'){
    view.addEventListener('offline',event=>{if(replaying||nativeFetch===undefined)return;event.stopImmediatePropagation();check()},true);
    view.addEventListener('online',()=>{++epoch;reachable=true;clearRetry()},true);
    view.addEventListener('pagehide',()=>{disposed=true;++epoch;clearRetry();activeController?.abort()},true);
  }
})();`;
const gzipBuffer = promisify(gzip);
function ensureMobileViewport(html) {
	const match = /<meta\b(?=[^>]*\bname\s*=\s*["']viewport["'])[^>]*>/iu.exec(html);
	if (match === null) {
		const head = /<head\b[^>]*>/iu.exec(html);
		if (head?.index === void 0) return html;
		const position = head.index + head[0].length;
		return `${html.slice(0, position)}<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">${html.slice(position)}`;
	}
	if (/\bviewport-fit\s*=\s*cover\b/iu.test(match[0])) return html;
	const content = /\bcontent\s*=\s*(["'])(.*?)\1/iu;
	const next = content.test(match[0]) ? match[0].replace(content, (_whole, quote, value) => `content=${quote}${value},viewport-fit=cover${quote}`) : match[0].replace(/\s*\/?>$/u, " content=\"width=device-width,initial-scale=1,viewport-fit=cover\">");
	return `${html.slice(0, match.index)}${next}${html.slice(match.index + match[0].length)}`;
}
function orderAuthenticatedSettings(entries, slotsProvider) {
	const mobile = entries.filter((entry) => entry !== null && typeof entry === "object" && entry.id === MOBILE_CLIENT_MODULE);
	const settings = entries.filter((entry) => entry !== null && typeof entry === "object" && entry.id === SETTINGS_MODULE);
	if (mobile.length === 0 || settings.length === 0) return false;
	if (mobile.length !== 1 || settings.length !== 1) throw new Error("upstream DSH mobile settings graph is ambiguous");
	if (!Array.isArray(mobile[0]?.inject) || !mobile[0].inject.includes(CONNECTION_MODULE) || !mobile[0].inject.includes(SIDEBAR_MODULE)) throw new Error("dsh-mobile client has unsupported dependencies");
	if (!Array.isArray(settings[0]?.inject)) throw new Error("upstream DSH settings module has unsupported dependencies");
	const remoteSettings = !settings[0].inject.includes(CONNECTION_MODULE);
	if (remoteSettings) {
		if (!settings[0].inject.includes(API_REMOTES_MODULE) || slotsProvider !== RENDERER_MODULE) throw new Error("upstream DSH settings module has unsupported dependencies");
		const remotes = entries.filter((entry) => entry !== null && typeof entry === "object" && entry.id === API_REMOTES_MODULE);
		const gateway = entries.filter((entry) => entry !== null && typeof entry === "object" && entry.id === API_GATEWAY_MODULE);
		if (remotes.length !== 1 || !Array.isArray(remotes[0]?.inject) || !remotes[0].inject.includes(API_GATEWAY_MODULE) || gateway.length !== 1 || !Array.isArray(gateway[0]?.inject) || !gateway[0].inject.includes(CONNECTION_MODULE)) throw new Error("upstream DSH settings Remote graph has unsupported dependencies");
		if (!gateway[0].inject.includes(MOBILE_CLIENT_MODULE)) gateway[0].inject = [...gateway[0].inject, MOBILE_CLIENT_MODULE];
	}
	mobile[0].inject = [CONNECTION_MODULE, slotsProvider];
	if (!settings[0].inject.includes(MOBILE_CLIENT_MODULE)) settings[0].inject = [...settings[0].inject, MOBILE_CLIENT_MODULE];
	return remoteSettings;
}
function revisionedMobileBatchPath(entries) {
	const key = createHash("sha256").update(DSH_MOBILE_VERSION).update(JSON.stringify(entries)).digest("hex");
	return {
		key,
		path: `${MOBILE_BOOT_BATCH_PREFIX}${key}.js`
	};
}
var ExcludedClientModulesError = class extends Error {
	constructor(message) {
		super(`excludedClientModules: ${message}`);
	}
};
/** A graph-selection conflict with a bounded diagnostic safe for authenticated callers. */
var ClientModuleConflictError = class extends HttpError {
	detail;
	constructor(detail) {
		super(409, "excluded_client_modules_invalid");
		this.detail = detail.replace(/[\u0000-\u001f\u007f]/gu, " ").replace(/(?:https?:\/\/|[a-z]:[\\/])\S+/giu, "[redacted]").slice(0, 512);
	}
};
function requiredClientModule(entry, phase) {
	return MOBILE_BOOT_CORE_MODULES.has(entry.id) || entry.immediately === true || phase !== "application";
}
function clientModuleDependencies(entry) {
	const dependencies = /* @__PURE__ */ new Set();
	for (const [field, edges] of [["inject", entry.inject], ["external", entry.external]]) {
		if (edges !== void 0 && (!Array.isArray(edges) || edges.some((id) => typeof id !== "string"))) throw new ExcludedClientModulesError(`upstream module ${entry.id} has malformed ${field} dependencies`);
		for (const dependency of edges ?? []) dependencies.add(dependency.endsWith("/client") ? dependency.slice(0, -7) : dependency);
	}
	return Object.freeze([...dependencies]);
}
function clientModulePhases(entries, batches) {
	const phases = /* @__PURE__ */ new Map();
	for (const batch of batches) for (const id of batch.entries) {
		if (phases.has(id)) throw new ExcludedClientModulesError(`upstream module ${id} belongs to multiple batches`);
		phases.set(id, batch.phase);
	}
	for (const entry of entries) if (!phases.has(entry.id)) throw new ExcludedClientModulesError(`upstream module ${entry.id} belongs to no batch`);
	return phases;
}
/** Read only installed module ids and declared edges from the same boot parser used for serving. */
function describeMobileClientModules(html) {
	const plan = parseMobileBootPlan(html);
	const ids = new Set(plan.entries.map((entry) => entry.id));
	const phases = plan.batches === void 0 ? /* @__PURE__ */ new Map() : clientModulePhases(plan.entries, plan.batches);
	return Object.freeze(plan.entries.map((entry) => Object.freeze({
		id: entry.id,
		required: requiredClientModule(entry, phases.get(entry.id)),
		dependencies: Object.freeze(clientModuleDependencies(entry).filter((id) => ids.has(id)))
	})));
}
/** Validate graph edges before removing application rows from both manifest views. */
function excludeMobileBootEntries(entries, batches, excludedIds) {
	if (excludedIds.length === 0) return;
	const excluded = new Set(excludedIds);
	if (excluded.size !== excludedIds.length) throw new ExcludedClientModulesError("duplicate module ids");
	const byId = new Map(entries.map((entry) => [entry.id, entry]));
	const phases = clientModulePhases(entries, batches);
	for (const id of excluded) {
		const entry = byId.get(id);
		if (entry === void 0) throw new ExcludedClientModulesError(`module ${id} is not installed in this DSH client graph`);
		if (requiredClientModule(entry, phases.get(id))) throw new ExcludedClientModulesError(`module ${id} is required for mobile boot or belongs to a bootstrap batch`);
	}
	for (const entry of entries) {
		if (excluded.has(entry.id)) continue;
		for (const packageId of clientModuleDependencies(entry)) if (excluded.has(packageId)) throw new ExcludedClientModulesError(`module ${entry.id} still depends on excluded module ${packageId}; exclude the dependent too or keep ${packageId}`);
	}
	entries.splice(0, entries.length, ...entries.filter((entry) => !excluded.has(entry.id)));
	for (const batch of batches) batch.entries = batch.entries.filter((id) => !excluded.has(id));
	batches.splice(0, batches.length, ...batches.filter((batch) => batch.entries.length > 0));
}
/**
* Parse one upstream boot manifest and rewire the layout entry onto the
* gateway-owned layout module. Optional exclusions remove application entries
* and identify every affected batch for reassembly. The dedicated frontend is
* authenticated in the gateway, so the layout needs no upstream address.
*/
function parseMobileBootPlan(html, excludedClientModules = []) {
	const assignment = /(?:window\.__DSH_BOOT__|globalThis\["__DSH_BOOT__"\])\s*=\s*/u.exec(html);
	if (assignment?.index === void 0) throw new Error("upstream DSH index has no boot manifest");
	const replaceStart = assignment.index;
	const valueStart = replaceStart + assignment[0].length;
	const scriptEnd = html.indexOf("<\/script>", valueStart);
	if (scriptEnd < 0) throw new Error("upstream DSH boot manifest script is incomplete");
	const source = html.slice(valueStart, scriptEnd).trim().replace(/;$/u, "");
	const parsed = JSON.parse(source);
	if (typeof parsed.rev !== "string" || !Array.isArray(parsed.entries)) throw new Error("upstream DSH boot manifest is malformed");
	const entries = parsed.entries;
	const layout = entries.filter((entry) => entry !== null && typeof entry === "object" && entry.id === MOBILE_LAYOUT_MODULE);
	if (layout.length !== 1 || typeof layout[0]?.url !== "string" || typeof layout[0].rev !== "string") throw new Error("upstream DSH boot manifest has no unique layout module");
	if (!Array.isArray(layout[0].inject)) throw new Error("upstream DSH layout module has unsupported dependencies");
	const dependencyProfile = MOBILE_LAYOUT_DEPENDENCY_PROFILES.find((profile) => profile.dependencies.every((dependency) => layout[0]?.inject?.includes(dependency)));
	if (dependencyProfile === void 0) throw new Error("upstream DSH layout module has unsupported dependencies");
	layout[0].url = MOBILE_LAYOUT_PATH;
	layout[0].rev = `dsh-mobile-layout-${DSH_MOBILE_VERSION}`;
	const parsedBatches = parsed.batches;
	if (parsedBatches === void 0) {
		if (excludedClientModules.length > 0) throw new ExcludedClientModulesError("this DSH version has no batched boot manifest; disable exclusions or update DSH");
		return Object.freeze({
			parsed,
			entries,
			slotProvider: dependencyProfile.slots,
			assignment: assignment[0],
			replaceStart,
			replaceEnd: scriptEnd
		});
	}
	if (!Array.isArray(parsedBatches)) throw new Error("upstream DSH boot manifest batches are malformed");
	const batches = parsedBatches;
	const entryById = new Map(entries.map((entry) => [entry.id, entry]));
	if (entryById.size !== entries.length) throw new Error("upstream DSH boot manifest has duplicate entries");
	const layoutBatches = [];
	for (const batch of batches) {
		if (batch === null || typeof batch !== "object" || batch.phase !== "bootstrap" && batch.phase !== "application" || typeof batch.url !== "string" || typeof batch.rev !== "string" || !Array.isArray(batch.entries) || batch.entries.length === 0 || batch.entries.some((id) => typeof id !== "string" || !entryById.has(id))) throw new Error("upstream DSH boot manifest batches are malformed");
		if (batch.entries.includes(MOBILE_LAYOUT_MODULE)) layoutBatches.push(batch);
	}
	if (layoutBatches.length !== 1 || layoutBatches[0]?.phase !== "application") throw new Error("upstream DSH boot manifest has no unique application layout batch");
	const layoutBatch = layoutBatches[0];
	const originalApplicationBatches = batches.filter((batch) => batch.phase === "application").map((batch) => ({
		...batch,
		entries: [...batch.entries]
	}));
	excludeMobileBootEntries(entries, batches, excludedClientModules);
	const affectedBatchUrls = new Set(originalApplicationBatches.filter((batch) => batch.entries.some((id) => excludedClientModules.includes(id))).map((batch) => batch.url));
	const rewrittenBatchEntries = batches.filter((batch) => batch === layoutBatch || batch.phase === "application" && affectedBatchUrls.has(batch.url)).map((batch) => ({
		batch,
		entries: [...batch.entries].sort((left, right) => left < right ? -1 : left > right ? 1 : 0).map((id) => {
			const entry = entryById.get(id);
			if (entry === void 0 || typeof entry.url !== "string" || typeof entry.rev !== "string") throw new Error("upstream DSH boot manifest batches are malformed");
			return Object.freeze({
				id,
				url: entry.url,
				rev: entry.rev
			});
		})
	}));
	const planEntries = rewrittenBatchEntries.find((candidate) => candidate.batch === layoutBatch)?.entries;
	if (planEntries === void 0) throw new Error("upstream DSH boot manifest lost the application layout batch");
	return Object.freeze({
		parsed,
		entries,
		batches,
		slotProvider: dependencyProfile.slots,
		assignment: assignment[0],
		replaceStart,
		replaceEnd: scriptEnd,
		layoutBatch,
		planEntries,
		originalApplicationBatches,
		rewrittenBatchEntries
	});
}
/**
* Partition one upstream application batch into merged batches plus pass-through
* rows. Every entry whose bundle is at or above the per-entry cap keeps its own
* upstream `/plugins` row (the gateway proxies it verbatim), because a merged
* batch cannot carry it. The remaining entries are greedily packed into merged
* batches under {@link MOBILE_BOOT_CHUNK_BYTES}; the layout module always merges,
* since its body is the gateway-owned layout file, never an upstream fetch.
*/
function splitMobileBootBatch(entries, sizes, passThrough) {
	const rows = [];
	const plans = [];
	let chunk;
	const flush = () => {
		if (chunk === void 0 || chunk.entries.length === 0) return;
		const revision = revisionedMobileBatchPath(chunk.entries);
		rows.push({
			phase: "application",
			url: revision.path,
			rev: revision.key,
			entries: chunk.ids
		});
		plans.push(Object.freeze({
			key: revision.key,
			path: revision.path,
			entries: Object.freeze(chunk.entries)
		}));
		chunk = void 0;
	};
	for (const entry of entries) {
		const size = sizes.get(entry.url);
		if ((passThrough.has(entry.url) || size !== void 0 && size >= MAX_MOBILE_BOOT_ENTRY_BYTES) && entry.id !== MOBILE_LAYOUT_MODULE) {
			rows.push({
				phase: "application",
				url: entry.url,
				rev: entry.rev,
				entries: [entry.id]
			});
			continue;
		}
		const bytes = (size ?? 0) + MOBILE_BOOT_SEPARATOR_BYTES;
		if (chunk !== void 0 && chunk.entries.length > 0 && chunk.bytes + bytes > MOBILE_BOOT_CHUNK_BYTES) flush();
		chunk ??= {
			ids: [],
			entries: [],
			bytes: 0
		};
		chunk.ids.push(entry.id);
		chunk.entries.push(entry);
		chunk.bytes += bytes;
	}
	flush();
	return {
		plans,
		rows
	};
}
function escapeMobilePreloadAttribute(value) {
	return value.replaceAll("&", "&amp;").replaceAll("\"", "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}
function mobileApplicationPreload(url) {
	return `<link rel="preload" as="script" href="${escapeMobilePreloadAttribute(url)}">`;
}
function preloadAttribute(tag, name) {
	const match = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "iu").exec(tag);
	return match?.[1] ?? match?.[2];
}
/** Replace only DSH's application-script preloads; bootstrap and unrelated links are untouched. */
function rewriteMobileApplicationPreloads(html, replacements) {
	if (replacements.size === 0) return html;
	const escaped = new Map([...replacements].map(([url, markup]) => [escapeMobilePreloadAttribute(url), markup]));
	return html.replace(/<link\b[^>]*>/giu, (tag) => {
		if (!preloadAttribute(tag, "rel")?.split(/\s+/u).includes("preload") || preloadAttribute(tag, "as") !== "script") return tag;
		return escaped.get(preloadAttribute(tag, "href") ?? "") ?? tag;
	});
}
function rewriteMobileIndexWithBatch(html, options = {}) {
	const plan = parseMobileBootPlan(html, options.excludedClientModules);
	const remoteSettings = orderAuthenticatedSettings(plan.entries, plan.slotProvider);
	let batches = [];
	let preloadReplacements = /* @__PURE__ */ new Map();
	if (plan.batches !== void 0 && plan.rewrittenBatchEntries !== void 0) {
		const rewrites = plan.rewrittenBatchEntries.map(({ batch, entries }) => ({
			batch,
			split: splitMobileBootBatch(entries, options.sizes ?? /* @__PURE__ */ new Map(), options.passThrough ?? /* @__PURE__ */ new Set())
		}));
		if (rewrites.reduce((count, item) => count + item.split.plans.length, 0) > MAX_MOBILE_BOOT_BATCHES) throw new Error(`upstream DSH mobile boot requires more than ${String(MAX_MOBILE_BOOT_BATCHES)} merged batches`);
		for (const { batch, split } of rewrites) {
			const at = plan.batches.indexOf(batch);
			if (at < 0) throw new Error("upstream DSH boot manifest lost an application batch");
			plan.batches.splice(at, 1, ...split.rows);
			batches = [...batches, ...split.plans];
		}
		for (const original of plan.originalApplicationBatches ?? []) {
			const replacement = rewrites.find((item) => item.batch.url === original.url);
			preloadReplacements.set(original.url, replacement === void 0 ? plan.batches.some((batch) => batch.url === original.url) ? mobileApplicationPreload(original.url) : "" : replacement.split.rows.map((row) => mobileApplicationPreload(row.url)).join(""));
		}
		batches = Object.freeze(batches);
		plan.parsed.rev = createHash("sha256").update(JSON.stringify({
			entries: plan.entries,
			batches: plan.batches
		})).digest("hex").slice(0, 16);
	}
	const replacement = `${MOBILE_GATEWAY_REACHABILITY_BOOTSTRAP}${remoteSettings ? MOBILE_AUTHENTICATED_TRANSPORT_BOOTSTRAP : ""}${mobileCsrfFetchBootstrap(options.csrfCookie ?? "dsh_ma_csrf")}window.__DSH_MOBILE_FRONTEND__="dedicated";${plan.assignment}${JSON.stringify(plan.parsed)};`;
	const rewritten = `${html.slice(0, plan.replaceStart)}${replacement}${html.slice(plan.replaceEnd)}`;
	return Object.freeze({
		html: ensureMobileGatewayMarker(ensureMobileViewport(ensureMobileCompatibility(rewriteMobileApplicationPreloads(rewritten, preloadReplacements)))),
		batches
	});
}
/** Rewrite the dedicated mobile graph; exclusions are opt-in and leave stock DSH unchanged. */
function rewriteMobileIndex(html, excludedClientModules = []) {
	return rewriteMobileIndexWithBatch(html, { excludedClientModules }).html;
}
var ByteLimitTransform = class extends Transform {
	maximum;
	total = 0;
	constructor(maximum) {
		super();
		this.maximum = maximum;
	}
	_transform(chunk, encoding, callback) {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
		this.total += buffer.length;
		if (this.total > this.maximum) {
			callback(new HttpError(413, "payload_too_large"));
			return;
		}
		callback(null, buffer);
	}
};
function stripIpv6Brackets(hostname) {
	return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}
function parsePemCertificates(contents, source) {
	const text = contents.toString("utf8");
	const pattern = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/gu;
	const blocks = text.match(pattern) ?? [];
	if (blocks.length === 0 || text.replace(pattern, "").trim() !== "") throw new Error(`${source} must contain only PEM certificates`);
	return blocks.map((pem) => {
		let certificate;
		try {
			certificate = new X509Certificate(pem);
		} catch (error) {
			throw new Error(`${source} contains an invalid certificate`, { cause: error });
		}
		return Object.freeze({
			pem: `${pem}\n`,
			certificate
		});
	});
}
function validateServerChain(chain) {
	const now = Date.now();
	for (const [index, entry] of chain.entries()) {
		if (Date.parse(entry.certificate.validFrom) > now || Date.parse(entry.certificate.validTo) <= now) throw new Error("TLS certificate chain contains a certificate that is not currently valid");
		if (index === 0) continue;
		if (entry.certificate.subject === entry.certificate.issuer && entry.certificate.verify(entry.certificate.publicKey)) throw new Error("TLS server certificate chain must not include a self-signed root");
		const child = chain[index - 1].certificate;
		if (!entry.certificate.ca || !child.checkIssued(entry.certificate) || !child.verify(entry.certificate.publicKey)) throw new Error("TLS server certificate chain is not an ordered leaf-to-intermediate chain");
	}
}
async function tlsOptions(config) {
	if (config.tls.mode === "disabled") throw new Error("TLS options requested for a disabled listener");
	const [certFile, key, additionalChainFile] = await Promise.all([
		readFile(config.tls.certFile),
		readFile(config.tls.keyFile),
		config.tls.caFile === void 0 ? Promise.resolve(void 0) : readFile(config.tls.caFile)
	]);
	const chain = [...parsePemCertificates(certFile, "tls.certFile"), ...additionalChainFile === void 0 ? [] : parsePemCertificates(additionalChainFile, "tls.caFile")];
	validateServerChain(chain);
	const leaf = chain[0].certificate;
	for (const authority of config.authorities) {
		const hostname = stripIpv6Brackets(authority.hostname);
		if ((isIP(hostname) === 0 ? leaf.checkHost(hostname) : leaf.checkIP(hostname)) === void 0) throw new Error(`TLS certificate does not cover configured authority ${hostname}`);
	}
	return {
		cert: chain.map((entry) => entry.pem).join(""),
		key,
		requestCert: false,
		minVersion: "TLSv1.3",
		maxHeaderSize: MAX_HEADER_BYTES
	};
}
function websocketAccept(key) {
	return createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`, "ascii").digest("base64");
}
function headerValue(headers, name) {
	const value = headers[name];
	return Array.isArray(value) ? void 0 : value;
}
function hasToken(header, token) {
	return header?.split(",").some((value) => value.trim().toLowerCase() === token) ?? false;
}
function rejectUpgrade(socket, status, code) {
	if (socket.destroyed) return;
	const body = `${JSON.stringify({ error: code })}\n`;
	socket.end([
		`HTTP/1.1 ${String(status)} ${STATUS_CODES[status] ?? "Bad Request"}`,
		"Connection: close",
		"Cache-Control: no-store",
		"Content-Type: application/json; charset=utf-8",
		"Referrer-Policy: no-referrer",
		"X-Content-Type-Options: nosniff",
		`Content-Length: ${String(Buffer.byteLength(body))}`,
		"",
		body
	].join("\r\n"));
}
function sanitizeRequestHeaders$1(request, upstream) {
	const headers = { host: upstream.host };
	if (request.headers.origin !== void 0) headers.origin = upstream.origin;
	if (request.headers["sec-fetch-site"] !== void 0) headers["sec-fetch-site"] = "same-origin";
	for (const name of [
		"accept",
		"accept-encoding",
		"accept-language",
		"content-encoding",
		"content-length",
		"content-type",
		"if-match",
		"if-modified-since",
		"if-none-match",
		"if-range",
		"if-unmodified-since",
		"range",
		"user-agent"
	]) {
		const value = request.headers[name];
		if (value !== void 0) headers[name] = value;
	}
	return headers;
}
const BLOCKED_RESPONSE_HEADERS = /* @__PURE__ */ new Set([
	"alt-svc",
	"cache-control",
	"connection",
	"content-security-policy",
	"content-security-policy-report-only",
	"cross-origin-embedder-policy",
	"cross-origin-opener-policy",
	"cross-origin-resource-policy",
	"expires",
	"keep-alive",
	"nel",
	"permissions-policy",
	"pragma",
	"proxy-authenticate",
	"referrer-policy",
	"report-to",
	"reporting-endpoints",
	"server",
	"set-cookie",
	"strict-transport-security",
	"trailer",
	"transfer-encoding",
	"upgrade",
	"via",
	"x-content-type-options",
	"x-frame-options",
	"x-powered-by"
]);
function sanitizeResponseHeaders$1(headers, upstream) {
	const clean = {};
	for (const [name, value] of Object.entries(headers)) {
		const lower = name.toLowerCase();
		if (value === void 0 || BLOCKED_RESPONSE_HEADERS.has(lower) || lower.startsWith("access-control-")) continue;
		if (lower === "location" && typeof value === "string") {
			try {
				const location = new URL(value, upstream);
				clean.location = location.origin === upstream.origin ? `${location.pathname}${location.search}${location.hash}` : value;
			} catch {
				continue;
			}
			continue;
		}
		clean[lower] = value;
	}
	return clean;
}
function acceptsGzip(header) {
	if (header === void 0) return false;
	let wildcard;
	for (const entry of header.split(",")) {
		const [rawName, ...parameters] = entry.split(";");
		const name = rawName?.trim().toLowerCase();
		if (name === void 0 || name === "") continue;
		let quality = 1;
		for (const parameter of parameters) {
			const match = /^\s*q\s*=\s*(0(?:\.\d+)?|1(?:\.0+)?)\s*$/iu.exec(parameter);
			if (match !== null) quality = Number(match[1]);
		}
		if (name === "gzip") return quality > 0;
		if (name === "*") wildcard = quality > 0;
	}
	return wildcard ?? false;
}
function isCompressibleContentType(value) {
	const contentType = Array.isArray(value) ? value[0] : value;
	if (contentType === void 0) return false;
	const mediaType = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
	return mediaType.startsWith("text/") || /^(?:application\/(?:javascript|json|xml|x-javascript)|image\/svg\+xml)$/u.test(mediaType);
}
function canCompressResponse(request, response) {
	const pathname = request.url?.split("?", 1)[0] ?? "";
	return (request.method === "GET" || request.method === "HEAD") && (pathname.startsWith("/plugins/") || pathname.startsWith("/assets/")) && response.statusCode === 200 && request.headers.range === void 0 && response.headers["content-range"] === void 0 && response.headers["content-encoding"] === void 0 && isCompressibleContentType(response.headers["content-type"]);
}
function revisionedStaticCacheControl(request, statusCode) {
	if (request.method !== "GET" && request.method !== "HEAD") return void 0;
	if (statusCode !== 200 && statusCode !== 304) return void 0;
	let target;
	try {
		target = new URL(request.url ?? "/", "https://dsh-mobile.invalid");
	} catch {
		return;
	}
	const revision = target.searchParams.get("rev");
	const hasRevision = revision !== null && /^[a-z0-9_-]{4,128}$/iu.test(revision);
	const hashedAsset = /^\/assets\/.*-[a-z0-9_-]{8,}\.[a-z0-9]+$/iu.test(target.pathname);
	if (!(target.pathname.startsWith("/plugins/") && hasRevision) && !(target.pathname.startsWith("/assets/") && (hasRevision || hashedAsset))) return void 0;
	return "private, max-age=31536000, immutable";
}
function addVaryAcceptEncoding(headers) {
	const existing = headers.vary;
	const values = (Array.isArray(existing) ? existing.map((value) => String(value)) : existing === void 0 ? [] : [String(existing)]).flatMap((value) => value.split(",").map((part) => part.trim()).filter(Boolean));
	if (!values.some((value) => value.toLowerCase() === "accept-encoding")) values.push("Accept-Encoding");
	headers.vary = values.join(", ");
}
function mapError(error) {
	if (error instanceof HttpError) return error;
	try {
		appendFileSync("/tmp/dsh-gateway-errors.log", `${(/* @__PURE__ */ new Date()).toISOString()} ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
	} catch {}
	if (error instanceof AccessError) return new HttpError(error.status, error.code);
	if (error instanceof MobileExtensionError) return new HttpError(error.status, error.code);
	return new HttpError(500, "internal_error");
}
function requestAbortedError() {
	const error = /* @__PURE__ */ new Error("request aborted");
	error.name = "AbortError";
	return error;
}
function isTransientUpstreamError(error) {
	if (!(error instanceof Error)) return false;
	const code = error.code;
	return typeof code === "string" && TRANSIENT_UPSTREAM_ERROR_CODES.has(code);
}
function upstreamTimeoutError() {
	const error = /* @__PURE__ */ new Error("upstream timeout");
	error.code = "ETIMEDOUT";
	return error;
}
function waitForAbortableDelay(delayMs, signal) {
	if (signal.aborted) return Promise.reject(requestAbortedError());
	return new Promise((resolve, reject) => {
		const aborted = () => {
			clearTimeout(timer);
			reject(requestAbortedError());
		};
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", aborted);
			resolve();
		}, delayMs);
		signal.addEventListener("abort", aborted, { once: true });
	});
}
function waitForRequestTask(task, signal) {
	if (signal.aborted) return Promise.reject(requestAbortedError());
	return new Promise((resolve, reject) => {
		const aborted = () => {
			reject(requestAbortedError());
		};
		signal.addEventListener("abort", aborted, { once: true });
		task.then((value) => {
			signal.removeEventListener("abort", aborted);
			resolve(value);
		}, (error) => {
			signal.removeEventListener("abort", aborted);
			reject(error);
		});
	});
}
function discoveryDeviceName() {
	const value = hostname().trim().replaceAll(/[\u0000-\u001f\u007f]/gu, "");
	return (value === "" ? "DeepSeek Harness" : value).slice(0, 63);
}
function discoveryMdnsHost(instanceId) {
	const label = hostname().toLowerCase().replaceAll(/[^a-z0-9-]/gu, "-").replaceAll(/^-+|-+$/gu, "").slice(0, 40);
	return `${label === "" ? "dsh" : label}-${instanceId.slice(0, 8)}.local`;
}
function discoveryBroadcastTargets(cidrs) {
	const targets = /* @__PURE__ */ new Set(["255.255.255.255"]);
	for (const cidr of cidrs) {
		if (cidr.bits !== 32 || cidr.prefix >= 32) continue;
		const hostBits = BigInt(32 - cidr.prefix);
		const broadcast = cidr.network | (1n << hostBits) - 1n;
		targets.add([
			24n,
			16n,
			8n,
			0n
		].map((shift) => Number(broadcast >> shift & 255n)).join("."));
	}
	return [...targets];
}
/** Keep Node's upgrade-owned socket safe after the HTTP parser removes its listener. */
function guardUpgradeSocket(socket) {
	socket.on("error", () => {
		if (!socket.destroyed) socket.destroy();
	});
}
function discoveryFailure(error) {
	const code = error instanceof Error && typeof error.code === "string" ? error.code : "unknown";
	return Object.freeze({
		code,
		message: error instanceof Error ? error.message : String(error)
	});
}
function extensionTarget(pathname) {
	const prefix = `${AUTH_PREFIX}/extensions`;
	if (pathname === prefix || pathname === `${prefix}/` || pathname === `${prefix}/manifest`) return { kind: "manifest" };
	if (pathname === `${prefix}/events`) return { kind: "events" };
	if (!pathname.startsWith(`${prefix}/`)) return void 0;
	const parts = pathname.slice(prefix.length + 1).split("/");
	const id = parts.shift();
	if (id === void 0 || !/^[a-z][a-z0-9-]{0,63}$/u.test(id)) return void 0;
	const leaf = parts.shift();
	if (leaf === "mobile.js" && parts.length === 0) return {
		kind: "script",
		id
	};
	if (leaf === "mobile.css" && parts.length === 0) return {
		kind: "style",
		id
	};
	if (leaf === "assets" && parts.length > 0) return {
		kind: "asset",
		id,
		path: parts.join("/")
	};
	if (leaf === "actions" && parts.length === 1 && /^[a-z][a-z0-9-]{0,63}$/u.test(parts[0])) return {
		kind: "action",
		id,
		action: parts[0]
	};
	if (leaf === "routes") return {
		kind: "route",
		id,
		path: `/${parts.join("/")}`.replace(/\/{2,}/gu, "/")
	};
}
const EXTENSION_GENERATION_HEADER = "x-dsh-mobile-extension-generation";
function extensionGeneration(value) {
	if (value === void 0) return void 0;
	if (!/^[a-f\d]{64}$/u.test(value)) throw new HttpError(400, "invalid_extension_generation");
	return value;
}
function mobileBootBatchKey(pathname) {
	return new RegExp(`^${MOBILE_BOOT_BATCH_PREFIX.replaceAll("/", "\\/")}([a-f\\d]{64})\\.js$`, "u").exec(pathname)?.[1];
}
function assertBoundedContentLength(request, maximum) {
	const declared = request.headers["content-length"];
	if (declared !== void 0 && (!/^\d+$/u.test(declared) || Number(declared) > maximum)) throw new HttpError(413, "payload_too_large");
}
async function readBoundedBody(request, maximum) {
	assertBoundedContentLength(request, maximum);
	const chunks = [];
	let total = 0;
	for await (const chunk of request) {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		total += buffer.length;
		if (total > maximum) throw new HttpError(413, "payload_too_large");
		chunks.push(buffer);
	}
	return Buffer.concat(chunks);
}
function extensionRequestHeaders(headers) {
	const allowed = /* @__PURE__ */ new Set([
		"accept",
		"content-type",
		"content-length",
		"content-range",
		"range",
		"if-none-match",
		"if-modified-since"
	]);
	const output = {};
	for (const [name, value] of Object.entries(headers)) {
		if (!allowed.has(name) || typeof value !== "string") continue;
		output[name] = value;
	}
	return Object.freeze(output);
}
function extensionContentType(path) {
	return {
		".css": "text/css; charset=utf-8",
		".csv": "text/csv; charset=utf-8",
		".gif": "image/gif",
		".html": "text/html; charset=utf-8",
		".jpeg": "image/jpeg",
		".jpg": "image/jpeg",
		".js": "text/javascript; charset=utf-8",
		".json": "application/json; charset=utf-8",
		".png": "image/png",
		".svg": "image/svg+xml",
		".webp": "image/webp"
	}[extname(path).toLowerCase()] ?? "application/octet-stream";
}
/** Authenticated TLS edge in front of the ordinary loopback-only DSH Web server. */
var MobileAccessGateway = class {
	config;
	extensions;
	upstreamAuthSource;
	extraWebSocketPaths;
	blockedUpgradeLog;
	onDiscoveryDegraded;
	access;
	listenerTlsEnabled;
	tlsEnabled;
	policy;
	/**
	* Public origins accepted on this listener besides its own bound authority.
	*
	* The LAN listener and every remote listener are entries of one Host: the same
	* pairing, the same devices, the same sessions. Keeping the accepted origin set
	* here (instead of one authority per listener) is what lets a phone that paired
	* over Wi-Fi open the FRP address without a 403 and vice versa.
	*/
	publicEntries = /* @__PURE__ */ new Set();
	/** Live entry source installed by the plugin; entries appear the moment a tunnel is ready. */
	dynamicEntriesSource;
	server;
	discoverySocket;
	discoveryTimer;
	/**
	* Why broadcast discovery is unavailable, if it is. Windows keeps separate TCP and
	* UDP port-exclusion tables, so the port the OS handed the TCP listener can be
	* refused for UDP. That degradation is survivable but must stay observable: without
	* it, "the phone cannot find this computer" has no diagnosable cause on the host.
	*/
	discoveryError;
	mdnsError;
	/** Names of the bundled mobile assets that could not be read, if any. */
	mobileAssetError;
	lastModuleExclusionError;
	bonjour;
	pairingCaCertificate;
	listenerPort;
	connectedSockets = /* @__PURE__ */ new Set();
	activeRequests = /* @__PURE__ */ new Map();
	activeWebSockets = /* @__PURE__ */ new Map();
	mobileBootBatches = /* @__PURE__ */ new Map();
	/** Cached upstream bundle byte sizes (HEAD probes), keyed by resource URL. */
	bootEntrySizeCache = /* @__PURE__ */ new Map();
	extensionEventListeners = /* @__PURE__ */ new Set();
	extensionEventRevision = 0;
	taskEventListeners = /* @__PURE__ */ new Set();
	deviceEventListeners = /* @__PURE__ */ new Map();
	pendingDeviceRevocations = /* @__PURE__ */ new Set();
	extensionChangeTimer;
	extensionChangeTask;
	legacyCustomDigest = "";
	upstreamCookie;
	upstreamCookieExpiresAt = 0;
	upstreamCookieTask;
	upstreamAuthRequest;
	nextOperationId = 1;
	closing = false;
	started = false;
	closeTask;
	removeSessionListener;
	removeExtensionContentListener;
	renewFailureLimiter;
	renewDeviceLimiter;
	renewInFlight = /* @__PURE__ */ new Set();
	probeFailureLimiter;
	probeDeviceLimiter;
	probeInFlight = /* @__PURE__ */ new Set();
	clientModulePreferences;
	e2e = new E2eRegistry();
	clientModuleOperations = /* @__PURE__ */ new Set();
	clientModuleTasks = /* @__PURE__ */ new Set();
	clientModuleRevocations = /* @__PURE__ */ new Set();
	authFailures;
	httpFailures;
	ownsAccess;
	constructor(config, store, extensions, upstreamAuthSource, extraWebSocketPaths, blockedUpgradeLog, onDiscoveryDegraded, clientModulePreferences, authFailureLog, httpFailureLog, sharedAccess) {
		this.config = config;
		this.extensions = extensions;
		this.upstreamAuthSource = upstreamAuthSource;
		this.extraWebSocketPaths = extraWebSocketPaths;
		this.blockedUpgradeLog = blockedUpgradeLog;
		this.onDiscoveryDegraded = onDiscoveryDegraded;
		this.ownsAccess = sharedAccess === void 0;
		this.authFailures = new AuthFailureRecorder(authFailureLog);
		this.httpFailures = new HttpFailureRecorder(httpFailureLog);
		this.clientModulePreferences = clientModulePreferences ?? new ClientModulePreferenceStore(join(dirname(config.stateFile), `${basename(config.stateFile)}.client-modules.json`), config.excludedClientModules);
		this.listenerTlsEnabled = config.tls.mode === "provided";
		this.tlsEnabled = config.publicTls;
		this.access = sharedAccess ?? new AccessController(store, {
			pairingInstanceId: config.instanceId,
			...config.legacyInstanceId === void 0 ? {} : { legacyInstanceId: config.legacyInstanceId },
			pairingTtlMs: config.pairingTtlMs,
			deviceTtlMs: config.deviceTtlMs,
			sessionTtlMs: config.sessionTtlMs,
			maxDevices: config.maxDevices,
			maxSessions: config.maxSessions,
			rateLimitWindowMs: config.rateLimitWindowMs,
			maxPairingAttempts: config.maxPairingAttempts,
			maxRateLimitKeys: config.maxRateLimitKeys
		});
		const renewLimit = Math.min(100, config.maxPairingAttempts * 4);
		const probeLimit = Math.min(1e3, config.maxDevices * 4);
		this.renewFailureLimiter = new BoundedRateLimiter(renewLimit, config.rateLimitWindowMs, config.maxRateLimitKeys);
		this.renewDeviceLimiter = new BoundedRateLimiter(renewLimit, config.rateLimitWindowMs, config.maxDevices);
		this.probeFailureLimiter = new BoundedRateLimiter(probeLimit, config.rateLimitWindowMs, config.maxRateLimitKeys);
		this.probeDeviceLimiter = new BoundedRateLimiter(probeLimit, config.rateLimitWindowMs, config.maxDevices);
		this.removeSessionListener = this.access.onSessionEnded((authorization, reason) => {
			if (reason === "revoked") {
				const cleanup = this.clientModulePreferences.removeDevice(authorization.deviceId).catch(() => {
					process.emitWarning("Unable to remove revoked device client preferences", { code: "DSH_MOBILE_PREFERENCE_CLEANUP_FAILED" });
				});
				this.clientModuleRevocations.add(cleanup);
				cleanup.finally(() => this.clientModuleRevocations.delete(cleanup));
				if (!this.pendingDeviceRevocations.has(authorization.deviceId)) {
					this.pendingDeviceRevocations.add(authorization.deviceId);
					this.broadcastDeviceRevoked(authorization.deviceId);
				}
				setImmediate(() => {
					this.abortSessionResources(authorization.sessionKey);
					this.pendingDeviceRevocations.delete(authorization.deviceId);
				});
			} else this.abortSessionResources(authorization.sessionKey);
		});
		this.removeExtensionContentListener = this.extensions?.onContentChanged(() => {
			this.broadcastExtensionChange();
		}) ?? (() => void 0);
	}
	/** Initialize durable state, validate TLS, and bind the externally reachable listener. */
	/** Refresh paired devices written by another gateway sharing the same device file. */
	async reloadDevices() {
		await this.access.reloadDevices();
	}
	/**
	* Accept these public entries on this listener in addition to its own authority.
	*
	* Called whenever a remote channel starts, stops or changes its public origin, so
	* one pairing works over LAN and over every remote entry without re-pairing. An
	* unstarted listener keeps the values and applies them when it binds.
	* @param origins - Public origins such as `https://phone.example.com`; malformed values are dropped.
	* @returns The normalized origins now accepted, in caller order.
	*/
	setPublicEntries(origins) {
		const accepted = [];
		for (const origin of origins) {
			const entry = parsePublicEntry(origin);
			if (entry !== void 0 && !accepted.includes(entry.origin)) accepted.push(entry.origin);
		}
		this.publicEntries.clear();
		for (const origin of accepted) this.publicEntries.add(origin);
		this.policy?.replacePublicOrigins(accepted);
		return Object.freeze(accepted);
	}
	/** Public entries this listener accepts besides its own bound authority. */
	publicEntryList() {
		return Object.freeze(this.policy?.listPublicOrigins() ?? [...this.publicEntries]);
	}
	/**
	* Read the accepted entry set from a live source instead of a fixed snapshot.
	*
	* A tunnel becomes ready at an arbitrary moment, and the phone reconnects the
	* instant it does. Registering entries only at start-up would answer that first
	* request with 403 — the "remote address is completely unusable" symptom — so
	* every listener resolves its entries per request through this source.
	* @param source - Returns public origins such as `https://phone.example.com`.
	*/
	setDynamicPublicEntries(source) {
		this.dynamicEntriesSource = source;
		this.policy?.setDynamicPublicOrigins(source === void 0 ? void 0 : () => this.resolveDynamicEntries());
	}
	resolveDynamicEntries() {
		const source = this.dynamicEntriesSource;
		if (source === void 0) return [...this.publicEntries];
		const merged = [...this.publicEntries];
		for (const origin of source()) {
			const entry = parsePublicEntry(origin);
			if (entry !== void 0 && !merged.includes(entry.origin)) merged.push(entry.origin);
		}
		return merged;
	}
	async start() {
		if (this.started || this.server !== void 0) throw new Error("mobile-access gateway cannot be started twice");
		this.started = true;
		if (this.ownsAccess) await this.access.initialize();
		try {
			await this.clientModulePreferences.initialize();
			if (this.config.pairingCaFile !== void 0) {
				const certificate = new X509Certificate(await readFile(this.config.pairingCaFile));
				const fingerprint = certificate.fingerprint256.replaceAll(":", "").toLowerCase();
				const expected = this.config.pairingCaFingerprint ?? this.config.instanceId;
				if (!certificate.ca || certificate.subject !== certificate.issuer || !certificate.verify(certificate.publicKey) || fingerprint !== expected) throw new Error("pairingCaFile must be the self-signed CA identified by pairingCaFingerprint");
				this.pairingCaCertificate = certificate.raw.toString("base64");
			}
			const missingAssets = [];
			for (const [label, file] of [["compatibility", this.config.mobileCompatibilityFile], ["layout", this.config.mobileLayoutFile]]) if (!(await lstat(file).catch(() => void 0))?.isFile()) missingAssets.push(label);
			this.mobileAssetError = missingAssets.length === 0 ? void 0 : `mobile_assets_missing_${missingAssets.join("_")}`;
			const handler = (request, response) => {
				this.handleExternalRequest(request, response).catch((error) => {
					const mapped = mapError(error);
					if (response.headersSent) response.destroy();
					else sendFailure(response, mapped.status, mapped.code, this.tlsEnabled);
				});
			};
			const server = this.listenerTlsEnabled ? createServer$2(await tlsOptions(this.config), handler) : createServer$1({ maxHeaderSize: MAX_HEADER_BYTES }, handler);
			this.server = server;
			server.maxHeadersCount = 64;
			server.maxConnections = this.config.maxConnections;
			server.headersTimeout = 1e4;
			server.requestTimeout = this.config.upstreamTimeoutMs;
			server.keepAliveTimeout = 5e3;
			server.on("connection", (socket) => {
				if (this.connectedSockets.size >= this.config.maxConnections) {
					socket.destroy();
					return;
				}
				this.connectedSockets.add(socket);
				socket.on("error", () => {
					socket.destroy();
				});
				socket.once("close", () => {
					this.connectedSockets.delete(socket);
				});
			});
			server.on("connect", (_request, socket) => {
				socket.destroy();
			});
			server.on("upgrade", (request, socket, head) => {
				const client = socket;
				guardUpgradeSocket(client);
				this.handleUpgrade(request, client, head).catch((error) => {
					const mapped = mapError(error);
					rejectUpgrade(client, mapped.status, mapped.code);
				});
			});
			server.on("clientError", (error, socket) => {
				const nodeCode = "code" in error && typeof error.code === "string" ? error.code : void 0;
				const failure = this.httpFailures.recordParser(nodeCode);
				rejectUpgrade(socket, failure.status, failure.code);
			});
			await new Promise((resolve, reject) => {
				const failed = (error) => {
					reject(error);
				};
				server.once("error", failed);
				server.listen(this.config.listenPort, this.config.listenHost, () => {
					server.off("error", failed);
					resolve();
				});
			});
			const address = server.address();
			if (address === null || typeof address === "string") throw new Error("gateway listener has no TCP address");
			this.listenerPort = address.port;
			this.policy = new RequestTrustPolicy(this.config.authorities, address.port, this.config.allowedCidrs, this.tlsEnabled, this.resolveDynamicEntries());
			if (this.dynamicEntriesSource !== void 0) this.policy.setDynamicPublicOrigins(() => this.resolveDynamicEntries());
			if (this.config.discovery) await this.startDiscovery(address.port);
			await this.pollLegacyCustomChanges();
			this.extensionChangeTimer = setInterval(() => {
				this.pollLegacyCustomChanges();
			}, EXTENSION_CHANGE_POLL_MS);
			this.extensionChangeTimer.unref();
		} catch (error) {
			await this.closeFailedStart();
			throw error;
		}
	}
	/** Install a newly signed provided leaf for future TLS handshakes without dropping sessions. */
	async refreshProvidedTls() {
		if (!this.listenerTlsEnabled || this.config.tls.mode !== "provided") throw new Error("gateway does not terminate provided TLS");
		const server = this.server;
		if (server === void 0 || !this.started || this.closing) throw new Error("gateway is not running");
		const options = await tlsOptions(this.config);
		if (this.server !== server || this.closing) throw new Error("gateway is not running");
		server.setSecureContext(options);
	}
	async startDiscovery(port) {
		const socket = createSocket("udp4");
		this.discoverySocket = socket;
		const announcement = this.discoveryAnnouncement(port);
		let binding = true;
		socket.on("error", (error) => {
			if (!binding) this.recordBroadcastFailure(error, true);
		});
		const sendAnnouncement = (targetPort, address) => {
			if (this.closing || this.discoveryError !== void 0) return;
			try {
				socket.send(announcement, targetPort, address, (error) => {
					if (error !== null) this.recordBroadcastFailure(error, true);
				});
			} catch (error) {
				this.recordBroadcastFailure(error, true);
			}
		};
		socket.on("message", (message, remote) => {
			if (this.closing || this.discoveryError !== void 0 || !message.equals(DISCOVERY_QUERY) || !addressAllowed(remote.address, this.config.allowedCidrs)) return;
			sendAnnouncement(remote.port, remote.address);
		});
		const bindHost = isIP(this.config.listenHost) === 4 && isLoopbackAddress(this.config.listenHost) ? this.config.listenHost : "0.0.0.0";
		if (await new Promise((resolve) => {
			const onBindError = (error) => {
				socket.off("error", onBindError);
				this.recordBroadcastFailure(error, false);
				resolve(false);
			};
			socket.once("error", onBindError);
			try {
				socket.bind(port, bindHost, () => {
					socket.off("error", onBindError);
					binding = false;
					try {
						socket.setBroadcast(true);
						resolve(true);
					} catch (error) {
						this.recordBroadcastFailure(error, true);
						resolve(false);
					}
				});
			} catch (error) {
				onBindError(error);
			}
		}) && this.discoveryError === void 0) {
			const announce = () => {
				for (const target of discoveryBroadcastTargets(this.config.allowedCidrs)) sendAnnouncement(port, target);
			};
			announce();
			if (this.discoveryError === void 0) {
				this.discoveryTimer = setInterval(announce, DISCOVERY_INTERVAL_MS);
				this.discoveryTimer.unref();
			}
		} else {
			this.discoverySocket = void 0;
			try {
				socket.close();
			} catch {}
		}
		const deviceName = discoveryDeviceName();
		const onMdnsError = (error) => {
			this.recordMdnsFailure(error);
		};
		const bonjour = new Bonjour({ disableIPv6: true }, onMdnsError);
		this.bonjour = bonjour;
		bonjour.server.mdns.on("error", onMdnsError);
		bonjour.publish({
			name: `${deviceName} (${this.config.instanceId.slice(0, 8)})`,
			type: MDNS_SERVICE_TYPE,
			protocol: "tcp",
			port,
			host: discoveryMdnsHost(this.config.instanceId),
			disableIPv6: true,
			txt: {
				deviceName,
				origin: this.address().origin,
				instanceId: this.config.instanceId,
				protocol: String(DISCOVERY_PROTOCOL)
			}
		});
	}
	reportDiscoveryDegraded(source, code) {
		try {
			this.onDiscoveryDegraded?.(source, code);
		} catch (error) {
			process.emitWarning(`dsh-yuyuan-m could not log ${source} discovery error: ${String(error)}`, { code: "DSH_MOBILE_DISCOVERY_LOG_FAILED" });
		}
	}
	recordBroadcastFailure(error, notify) {
		if (this.closing || this.discoveryError !== void 0) return;
		this.discoveryError = discoveryFailure(error);
		if (this.discoveryTimer !== void 0) clearInterval(this.discoveryTimer);
		this.discoveryTimer = void 0;
		if (notify) this.reportDiscoveryDegraded("broadcast", this.discoveryError.code);
	}
	recordMdnsFailure(error) {
		if (this.closing || this.mdnsError !== void 0) return;
		this.mdnsError = discoveryFailure(error);
		this.reportDiscoveryDegraded("mdns", this.mdnsError.code);
	}
	discoveryAnnouncement(port) {
		return Buffer.from(JSON.stringify({
			deviceName: discoveryDeviceName(),
			origin: this.address().origin,
			port,
			protocol: DISCOVERY_PROTOCOL,
			instanceId: this.config.instanceId
		}), "utf8");
	}
	async closeFailedStart() {
		if (this.extensionChangeTimer !== void 0) clearInterval(this.extensionChangeTimer);
		this.extensionChangeTimer = void 0;
		this.removeExtensionContentListener();
		if (this.discoveryTimer !== void 0) clearInterval(this.discoveryTimer);
		this.discoveryTimer = void 0;
		await this.closeBonjour();
		this.discoverySocket?.close();
		this.discoverySocket = void 0;
		for (const socket of this.connectedSockets) socket.destroy();
		const server = this.server;
		this.server = void 0;
		if (server?.listening === true) await new Promise((resolve) => {
			server.close(() => resolve());
		});
		await this.access.close();
	}
	async closeBonjour() {
		const bonjour = this.bonjour;
		this.bonjour = void 0;
		if (bonjour === void 0) return;
		await new Promise((resolve) => {
			bonjour.unpublishAll(() => {
				bonjour.destroy(() => resolve());
			});
		});
	}
	/** Actual bound address, available after start and safe for loopback status output. */
	address() {
		if (this.listenerPort === void 0 || this.policy === void 0) throw new Error("gateway is not listening");
		const origin = this.policy.origins.values().next().value;
		if (origin === void 0) throw new Error("gateway has no public authority");
		return Object.freeze({
			host: this.config.listenHost,
			port: this.listenerPort,
			origin
		});
	}
	/**
	* Report which discovery channels this gateway actually owns.
	*
	* Broadcast discovery degrades on its own when its UDP port cannot be bound, so
	* callers need to tell "discovery is off" from "discovery was never attempted".
	* mDNS is published independently and is unaffected by that failure.
	*/
	discoveryStatus() {
		return Object.freeze({
			broadcast: this.discoverySocket !== void 0 && this.discoveryTimer !== void 0,
			mdns: this.bonjour !== void 0 && this.mdnsError === void 0,
			...this.discoveryError === void 0 ? {} : { errorCode: `discovery_broadcast_${this.discoveryError.code}` },
			...this.mdnsError === void 0 ? {} : { mdnsErrorCode: `discovery_mdns_${this.mdnsError.code}` },
			...this.mobileAssetError === void 0 ? {} : { mobileAssetsErrorCode: this.mobileAssetError }
		});
	}
	requirePolicy() {
		if (this.policy === void 0 || this.closing) throw new HttpError(503, "unavailable");
		return this.policy;
	}
	authorize(request) {
		const cookies = browserAuthCookies(request.headers.cookie);
		const name = this.tlsEnabled && cookies.has("__Host-dsh_ma_session") ? HOST_SESSION_COOKIE : SESSION_COOKIE;
		return authenticatedCookie(cookies.get(name) ?? [], (token) => this.access.authorizeSession(token)).result;
	}
	requireCsrf(request, authorization) {
		const value = headerValue(request.headers, "x-yuyuan-mobile-csrf") ?? headerValue(request.headers, "x-dsh-mobile-csrf");
		this.access.assertCsrf(authorization, value);
	}
	setSessionCookies(response, result, now) {
		const maxAge = (result.sessionExpiresAt - now) / 1e3;
		response.setHeader("Set-Cookie", [
			cookie(SESSION_COOKIE, result.sessionToken, {
				tls: this.tlsEnabled,
				httpOnly: true,
				path: "/",
				maxAgeSeconds: maxAge
			}),
			cookie(CSRF_COOKIE, result.csrfToken, {
				tls: this.tlsEnabled,
				httpOnly: false,
				path: "/",
				maxAgeSeconds: maxAge
			}),
			...this.tlsEnabled ? [cookie(HOST_SESSION_COOKIE, result.sessionToken, {
				tls: true,
				httpOnly: true,
				path: "/",
				maxAgeSeconds: maxAge
			}), cookie(HOST_CSRF_COOKIE, result.csrfToken, {
				tls: true,
				httpOnly: false,
				path: "/",
				maxAgeSeconds: maxAge
			})] : []
		]);
	}
	setBrowserDeviceBinding(response, deviceId, deviceExpiresAt) {
		if (!this.tlsEnabled) return;
		const existing = response.getHeader("Set-Cookie");
		response.setHeader("Set-Cookie", [...existing, cookie(HOST_DEVICE_COOKIE, deviceId, {
			tls: true,
			httpOnly: true,
			path: "/",
			maxAgeSeconds: (deviceExpiresAt - Date.now()) / 1e3
		})]);
	}
	/** Separate malformed or invalid requests from device-authenticated work without trusting forwarded addresses. */
	async withDeviceRequest(request, failureLimiter, deviceLimiter, inFlight, validate, operation) {
		let device;
		try {
			device = await validate();
		} catch (error) {
			if ((error instanceof HttpError || error instanceof AccessError) && error.status >= 400 && error.status < 500 && !failureLimiter.take(request.socket.remoteAddress ?? "unknown", Date.now())) throw new HttpError(429, "rate_limited");
			throw error;
		}
		if (inFlight.has(device.deviceId)) throw new HttpError(429, "rate_limited");
		const now = Date.now();
		const activeIds = new Set(this.access.listDevices().filter((candidate) => candidate.revokedAt === void 0 && candidate.expiresAt > now).map((candidate) => candidate.id));
		deviceLimiter.retainKeys(activeIds);
		if (!deviceLimiter.take(device.deviceId, now)) throw new HttpError(429, "rate_limited");
		inFlight.add(device.deviceId);
		try {
			return await operation(device);
		} finally {
			inFlight.delete(device.deviceId);
		}
	}
	async handlePair(request, response) {
		const body = await readJsonObject(request, MAX_CONTROL_BODY_BYTES);
		if (typeof body.token !== "string" || body.label !== void 0 && typeof body.label !== "string" || body.model !== void 0 && typeof body.model !== "string" || body.platform !== void 0 && typeof body.platform !== "string" || body.clientInstance !== void 0 && typeof body.clientInstance !== "string") throw new HttpError(400, "bad_request");
		const result = await this.access.pair(request.socket.remoteAddress ?? "unknown", body.token, body.label, body.model, body.platform, body.clientInstance, this.config.instanceId);
		const now = Date.now();
		this.setSessionCookies(response, result, now);
		const sessionCookies = response.getHeader("Set-Cookie");
		response.setHeader("Set-Cookie", [...sessionCookies, cookie(DEVICE_COOKIE, result.deviceToken, {
			tls: this.tlsEnabled,
			httpOnly: true,
			path: "/mobile-access/auth/renew",
			maxAgeSeconds: (result.deviceExpiresAt - now) / 1e3
		})]);
		this.setBrowserDeviceBinding(response, result.deviceId, result.deviceExpiresAt);
		sendJson(response, 201, {
			paired: true,
			deviceId: result.deviceId,
			csrfToken: result.csrfToken,
			sessionExpiresAt: result.sessionExpiresAt
		}, this.tlsEnabled);
	}
	async handleRenew(request, response) {
		await this.access.reloadDevices();
		await this.withDeviceRequest(request, this.renewFailureLimiter, this.renewDeviceLimiter, this.renewInFlight, async () => {
			await readJsonObject(request, MAX_CONTROL_BODY_BYTES);
			const cookies = browserAuthCookies(request.headers.cookie);
			const bindings = this.tlsEnabled ? cookies.get(HOST_DEVICE_COOKIE) : void 0;
			if (bindings !== void 0 && bindings.length !== 1) throw new HttpError(401, "authentication_failed");
			const device = authenticatedCookie(cookies.get("dsh_ma_device") ?? [], (token) => this.access.authorizeDevice(token), (candidate) => bindings === void 0 || candidate.deviceId === bindings[0]);
			return {
				deviceId: device.result.deviceId,
				token: device.value,
				credential: device.result
			};
		}, async (selected) => {
			const result = await this.access.renew(selected.token);
			this.setSessionCookies(response, result, Date.now());
			this.setBrowserDeviceBinding(response, result.deviceId, selected.credential.deviceExpiresAt);
			sendJson(response, 200, {
				renewed: true,
				deviceId: result.deviceId,
				csrfToken: result.csrfToken,
				sessionExpiresAt: result.sessionExpiresAt
			}, this.tlsEnabled);
		});
	}
	/** CA-backed entries retain their pin; public entries project the authenticated credential's identity. */
	nativeResponseInstanceId(result) {
		return this.config.pairingCaFile === void 0 ? result.nativeInstanceId ?? this.config.instanceId : this.config.instanceId;
	}
	async handleNativePair(request, response) {
		const body = await readJsonObject(request, MAX_CONTROL_BODY_BYTES);
		if (typeof body.token !== "string" || body.label !== void 0 && typeof body.label !== "string" || body.model !== void 0 && typeof body.model !== "string" || body.platform !== void 0 && typeof body.platform !== "string" || body.clientInstance !== void 0 && typeof body.clientInstance !== "string") throw new HttpError(400, "bad_request");
		const result = await this.access.pair(request.socket.remoteAddress ?? "unknown", body.token, body.label, body.model, body.platform, body.clientInstance, this.config.instanceId);
		sendJson(response, 201, {
			instanceId: this.nativeResponseInstanceId(result),
			deviceId: result.deviceId,
			deviceToken: result.deviceToken,
			deviceExpiresAt: result.deviceExpiresAt,
			sessionToken: result.sessionToken,
			csrfToken: result.csrfToken,
			sessionExpiresAt: result.sessionExpiresAt
		}, this.tlsEnabled);
	}
	async handleNativeRenew(request, response) {
		await this.access.reloadDevices();
		await this.withDeviceRequest(request, this.renewFailureLimiter, this.renewDeviceLimiter, this.renewInFlight, async () => {
			const body = await readJsonObject(request, MAX_CONTROL_BODY_BYTES);
			if (typeof body.deviceToken !== "string") throw new HttpError(400, "bad_request");
			for (const field of [
				"label",
				"model",
				"platform"
			]) if (body[field] !== void 0 && typeof body[field] !== "string") throw new HttpError(400, "bad_request");
			return {
				deviceId: this.access.authorizeDevice(body.deviceToken).deviceId,
				token: body.deviceToken,
				label: body.label,
				model: body.model,
				platform: body.platform
			};
		}, async (selected) => {
			const result = await this.access.renew(selected.token, {
				...selected.label === void 0 ? {} : { label: selected.label },
				...selected.model === void 0 ? {} : { model: selected.model },
				...selected.platform === void 0 ? {} : { platform: selected.platform }
			});
			sendJson(response, 200, {
				instanceId: this.nativeResponseInstanceId(result),
				deviceId: result.deviceId,
				sessionToken: result.sessionToken,
				csrfToken: result.csrfToken,
				sessionExpiresAt: result.sessionExpiresAt
			}, this.tlsEnabled);
		});
	}
	async handleNativeProbe(request, response) {
		await this.access.reloadDevices();
		await this.withDeviceRequest(request, this.probeFailureLimiter, this.probeDeviceLimiter, this.probeInFlight, async () => {
			const body = await readJsonObject(request, MAX_CONTROL_BODY_BYTES);
			if (typeof body.deviceToken !== "string") throw new HttpError(400, "bad_request");
			return {
				deviceId: this.access.authorizeDevice(body.deviceToken).deviceId,
				token: body.deviceToken
			};
		}, async (selected) => {
			const result = await this.access.probe(selected.token);
			sendJson(response, 200, {
				instanceId: this.nativeResponseInstanceId(result),
				deviceId: result.deviceId,
				deviceExpiresAt: result.deviceExpiresAt
			}, this.tlsEnabled);
		});
	}
	async handleLogout(request, response) {
		await readJsonObject(request, MAX_CONTROL_BODY_BYTES);
		const authorization = this.authorize(request);
		this.requireCsrf(request, authorization);
		this.access.logout(authorization);
		response.setHeader("Set-Cookie", [
			cookie(SESSION_COOKIE, "", {
				tls: this.tlsEnabled,
				httpOnly: true,
				path: "/",
				maxAgeSeconds: 0
			}),
			cookie(CSRF_COOKIE, "", {
				tls: this.tlsEnabled,
				httpOnly: false,
				path: "/",
				maxAgeSeconds: 0
			}),
			...this.tlsEnabled ? [cookie(HOST_SESSION_COOKIE, "", {
				tls: true,
				httpOnly: true,
				path: "/",
				maxAgeSeconds: 0
			}), cookie(HOST_CSRF_COOKIE, "", {
				tls: true,
				httpOnly: false,
				path: "/",
				maxAgeSeconds: 0
			})] : []
		]);
		sendJson(response, 200, { loggedOut: true }, this.tlsEnabled);
	}
	async handleExternalRequest(request, response) {
		let target;
		try {
			target = parseRequestTarget(request.url);
		} catch (error) {
			if (error instanceof HttpError && error.status === 400) this.httpFailures.recordTarget();
			throw error;
		}
		const policy = this.requirePolicy();
		const isMutation = request.method !== "GET" && request.method !== "HEAD";
		assertExternalTrust(request, policy, isMutation);
		if (target.decodedPathname === "/api/mobile-access" || target.decodedPathname.startsWith(`/api/mobile-access/`)) throw new HttpError(404, "not_found");
		if (request.method === "TRACE" || request.method === "CONNECT") throw new HttpError(405, "method_not_allowed");
		if (target.search === "" && request.method === "GET" && target.decodedPathname === `/mobile-access/health`) {
			sendJson(response, 200, { ok: true }, this.tlsEnabled);
			return;
		}
		if (target.search === "" && request.method === "GET" && target.decodedPathname === `/mobile-access/metadata`) {
			sendJson(response, 200, {
				version: 1,
				pluginVersion: DSH_MOBILE_VERSION,
				minimumAndroidAppVersion: MINIMUM_ANDROID_APP_VERSION,
				discoveryProtocol: DISCOVERY_PROTOCOL,
				entries: [this.address().origin, ...this.publicEntryList()]
			}, this.tlsEnabled);
			return;
		}
		if (target.search === "" && request.method === "GET" && target.decodedPathname === `/mobile-access/discovery`) {
			sendJson(response, 200, {
				deviceName: discoveryDeviceName(),
				origin: this.address().origin,
				port: this.address().port,
				protocol: DISCOVERY_PROTOCOL,
				instanceId: this.config.instanceId,
				entries: [this.address().origin, ...this.publicEntryList()]
			}, this.tlsEnabled);
			return;
		}
		if (target.search === "" && request.method === "GET" && target.decodedPathname === `/mobile-access/ca.cer`) {
			if (this.pairingCaCertificate === void 0) throw new HttpError(404, "not_found");
			const body = Buffer.from(this.pairingCaCertificate, "base64");
			setSecurityHeaders(response, this.tlsEnabled);
			response.writeHead(200, {
				"Content-Type": "application/pkix-cert",
				"Content-Length": body.length,
				"Cache-Control": "no-store"
			});
			response.end(body);
			return;
		}
		if (target.search === "" && request.method === "GET" && (target.decodedPathname === `/mobile-access/pair` || target.decodedPathname === `/mobile-access/pair.js`)) {
			const languageHeader = request.headers["accept-language"];
			const locale = resolveAuthPageLocale(typeof languageHeader === "string" ? languageHeader : void 0);
			setSecurityHeaders(response, this.tlsEnabled);
			response.setHeader("Vary", "Accept-Language");
			if (!this.access.pairingStatus().open) {
				const closedBody = renderPairClosedPage(locale);
				response.writeHead(200, {
					"Content-Type": "text/html; charset=utf-8",
					"Content-Length": Buffer.byteLength(closedBody),
					"Cache-Control": "no-store"
				});
				response.end(closedBody);
				return;
			}
			const body = target.decodedPathname.endsWith(".js") ? renderPairScript(locale) : renderPairPage(locale);
			response.writeHead(200, {
				"Content-Type": target.decodedPathname.endsWith(".js") ? "text/javascript; charset=utf-8" : "text/html; charset=utf-8",
				"Content-Length": Buffer.byteLength(body),
				"Cache-Control": "no-store"
			});
			response.end(body);
			return;
		}
		if (request.method === "GET" && (target.decodedPathname === `/mobile-access/login` || target.decodedPathname === `/mobile-access/login.js`)) {
			if (target.decodedPathname.endsWith(".js") && target.search !== "") throw new HttpError(400, "bad_request");
			const languageHeader = request.headers["accept-language"];
			const locale = resolveAuthPageLocale(typeof languageHeader === "string" ? languageHeader : void 0);
			setSecurityHeaders(response, this.tlsEnabled);
			response.setHeader("Vary", "Accept-Language");
			const body = target.decodedPathname.endsWith(".js") ? renderLoginScript(locale) : renderLoginPage(locale);
			response.writeHead(200, {
				"Content-Type": target.decodedPathname.endsWith(".js") ? "text/javascript; charset=utf-8" : "text/html; charset=utf-8",
				"Content-Length": Buffer.byteLength(body),
				"Cache-Control": "no-store"
			});
			response.end(body);
			return;
		}
		if (target.search === "" && request.method === "POST" && target.decodedPathname === `/mobile-access/auth/pair`) {
			await this.handlePair(request, response);
			return;
		}
		if (target.search === "" && request.method === "POST" && target.decodedPathname === `/mobile-access/auth/renew`) {
			await this.handleRenew(request, response);
			return;
		}
		if (target.search === "" && request.method === "POST" && target.decodedPathname === `/mobile-access/auth/native-pair`) {
			await this.handleNativePair(request, response);
			return;
		}
		if (target.search === "" && request.method === "POST" && target.decodedPathname === `/mobile-access/auth/native-renew`) {
			await this.handleNativeRenew(request, response);
			return;
		}
		if (target.search === "" && request.method === "POST" && target.decodedPathname === `/mobile-access/auth/native-probe`) {
			await this.handleNativeProbe(request, response);
			return;
		}
		if (target.search === "" && request.method === "POST" && target.decodedPathname === `/mobile-access/auth/logout`) {
			await this.handleLogout(request, response);
			return;
		}
		const computerImages = request.method === "GET" && target.decodedPathname === `/mobile-access/computer-images`;
		const computerImage = request.method === "GET" && target.decodedPathname === `/mobile-access/computer-image`;
		const clientModules = target.decodedPathname === `${AUTH_PREFIX}/client-modules`;
		const e2eRequest = target.decodedPathname === `/mobile-access/e2e/hello` || target.decodedPathname === `/mobile-access/e2e/status`;
		const requestedExtension = extensionTarget(target.decodedPathname);
		const requestedMobileBootBatch = mobileBootBatchKey(target.decodedPathname);
		const customAsset = request.method === "GET" || request.method === "HEAD" ? target.decodedPathname === `/mobile-access/custom.css` ? {
			file: this.config.customCssFile,
			contentType: "text/css; charset=utf-8",
			fallback: CUSTOM_STYLE_FALLBACK
		} : target.decodedPathname === `/mobile-access/custom.js` ? {
			file: this.config.customScriptFile,
			contentType: "text/javascript; charset=utf-8",
			fallback: CUSTOM_SCRIPT_FALLBACK
		} : target.decodedPathname === MOBILE_LAYOUT_PATH ? {
			file: this.config.mobileLayoutFile,
			contentType: "text/javascript; charset=utf-8",
			fallback: void 0
		} : target.decodedPathname === MOBILE_COMPAT_PATH ? {
			file: this.config.mobileCompatibilityFile,
			contentType: "text/javascript; charset=utf-8",
			fallback: void 0
		} : void 0 : void 0;
		if (customAsset === void 0 && requestedMobileBootBatch === void 0 && !computerImages && !computerImage && !clientModules && !e2eRequest && extensionTarget(target.decodedPathname) === void 0 && (target.decodedPathname === "/mobile-access" || target.decodedPathname.startsWith(`/mobile-access/`))) throw new HttpError(404, "not_found");
		if (![
			"GET",
			"HEAD",
			"POST",
			"PUT",
			"PATCH",
			"DELETE"
		].includes(request.method ?? "") && requestedExtension?.kind !== "route") throw new HttpError(405, "method_not_allowed");
		let authorization;
		try {
			authorization = this.authorize(request);
		} catch (error) {
			const mapped = mapError(error);
			this.authFailures.record("authorize", mapped.status, request, target.decodedPathname, policy.canonicalOrigin(request.headers.origin));
			const acceptsHtml = request.headers.accept?.split(",").some((value) => value.trim().split(";", 1)[0] === "text/html") ?? false;
			const topLevel = request.method === "GET" && acceptsHtml && (request.headers["sec-fetch-dest"] === void 0 || request.headers["sec-fetch-dest"] === "document") && target.decodedPathname !== "/api" && !target.decodedPathname.startsWith("/api/");
			if (mapped.status === 401 && topLevel) {
				const returnPath = target.raw.length <= 2048 ? target.raw : "/";
				setSecurityHeaders(response, this.tlsEnabled);
				response.writeHead(302, {
					Location: `${AUTH_PREFIX}/login?return=${encodeURIComponent(returnPath)}`,
					"Content-Length": 0
				});
				response.end();
				return;
			}
			throw error;
		}
		if (isMutation) try {
			this.requireCsrf(request, authorization);
		} catch (error) {
			this.authFailures.record("csrf", mapError(error).status, request, target.decodedPathname, policy.canonicalOrigin(request.headers.origin), authorization);
			throw error;
		}
		if (target.search === "" && request.method === "POST" && target.decodedPathname === `/mobile-access/e2e/hello`) {
			const body = await readJsonObject(request, MAX_CONTROL_BODY_BYTES);
			if (typeof body.clientPublicKey !== "string") throw new HttpError(400, "bad_request");
			let hello;
			try {
				hello = this.e2e.hello(authorization.deviceId, body.clientPublicKey);
			} catch {
				throw new HttpError(400, "e2e_handshake_failed");
			}
			sendJson(response, 200, {
				ok: true,
				...hello
			}, this.tlsEnabled);
			return;
		}
		if (target.search === "" && request.method === "GET" && target.decodedPathname === `/mobile-access/e2e/status`) {
			sendJson(response, 200, {
				ok: true,
				...this.e2e.status()
			}, this.tlsEnabled);
			return;
		}
		if (clientModules) {
			if (target.search !== "") throw new HttpError(400, "bad_request");
			if (request.method !== "GET" && request.method !== "POST") throw new HttpError(405, "method_not_allowed");
			const operation = this.allocateRequest(authorization, response, {});
			const onClose = () => {
				operation.abort();
				operation.release();
			};
			response.once("close", onClose);
			try {
				let kind = "describe";
				let excluded;
				if (request.method === "POST") {
					const body = await readJsonObject(request, this.config.maxBodyBytes);
					const keys = Object.keys(body);
					if (keys.length !== 1) throw new HttpError(400, "bad_request");
					if (keys[0] === "reset" && body.reset === true) kind = "reset";
					else if (keys[0] === "excludedClientModules") {
						kind = "configure";
						excluded = body.excludedClientModules;
					} else throw new HttpError(400, "bad_request");
				}
				const view = await this.clientModulePreferenceOperation(kind, excluded, authorization.deviceId, operation.signal);
				operation.signal.throwIfAborted();
				sendJson(response, 200, view, this.tlsEnabled);
			} catch (error) {
				if (operation.signal.aborted) return;
				if (error instanceof ClientModuleConflictError) sendJson(response, 409, {
					error: error.code,
					detail: error.detail
				}, this.tlsEnabled);
				else throw error;
			} finally {
				response.removeListener("close", onClose);
				operation.release();
			}
			return;
		}
		const extension = requestedExtension;
		if (extension !== void 0) {
			await this.handleExtensionRequest(extension, target, request, response, authorization);
			return;
		}
		if (requestedMobileBootBatch !== void 0) {
			await this.serveMobileBootBatch(requestedMobileBootBatch, request, response, authorization);
			return;
		}
		if (customAsset !== void 0) {
			const operation = this.allocateRequest(authorization, response, {});
			try {
				let body;
				let mtime;
				try {
					body = await readFile(customAsset.file, { signal: operation.signal });
					try {
						mtime = (await stat(customAsset.file)).mtime;
					} catch {}
				} catch (error) {
					if (error.code !== "ENOENT") throw error;
					if (customAsset.fallback === void 0) throw new HttpError(503, "mobile_frontend_unavailable");
					body = Buffer.from(customAsset.fallback);
				}
				if (body.byteLength > 262144) throw new HttpError(413, "payload_too_large");
				const etag = `"${createHash("sha256").update(body).digest("hex")}"`;
				const responseHeaders = { ETag: etag };
				if (mtime !== void 0) responseHeaders["Last-Modified"] = mtime.toUTCString();
				if (matchesIfNoneMatch(headerValue(request.headers, "if-none-match"), etag)) {
					setSecurityHeaders(response, this.tlsEnabled);
					response.writeHead(304, responseHeaders);
					response.end();
					return;
				}
				setSecurityHeaders(response, this.tlsEnabled);
				response.writeHead(200, {
					...responseHeaders,
					"Content-Type": customAsset.contentType,
					"Content-Length": body.byteLength
				});
				if (request.method === "HEAD") response.end();
				else response.end(body);
				return;
			} finally {
				operation.release();
			}
		}
		if (computerImages) {
			const operation = this.allocateRequest(authorization, response, {});
			try {
				const query = new URL(target.raw, this.address().origin).searchParams;
				sendJson(response, 200, await listComputerImages(query.get("path"), operation.signal), this.tlsEnabled);
				return;
			} finally {
				operation.release();
			}
		}
		if (computerImage) {
			const operation = this.allocateRequest(authorization, response, {});
			try {
				const query = new URL(target.raw, this.address().origin).searchParams;
				const image = await readComputerImage(query.get("path"), operation.signal);
				setSecurityHeaders(response, this.tlsEnabled);
				response.writeHead(200, {
					"Content-Type": image.contentType,
					"Content-Length": image.body.byteLength,
					"Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(image.name)}`
				});
				response.end(image.body);
				return;
			} finally {
				operation.release();
			}
		}
		const stockFrontend = new URL(target.raw, this.address().origin).searchParams.get("frontend") === "stock";
		const acceptsHtml = request.headers.accept?.split(",").some((value) => value.trim().split(";", 1)[0] === "text/html") ?? false;
		const frontendDocument = target.decodedPathname === "/" || target.decodedPathname === "/index.html";
		if (request.method === "GET" && frontendDocument && acceptsHtml) {
			if (stockFrontend && target.decodedPathname === "/") request.url = "/";
			await this.proxyMobileIndex(request, response, authorization, stockFrontend);
			return;
		}
		if (stockFrontend && target.decodedPathname === "/") request.url = "/";
		await this.proxyHttp(request, response, authorization);
	}
	async handleExtensionRequest(targetInfo, target, request, response, authorization) {
		const extensions = this.extensions;
		if (extensions === void 0) throw new HttpError(404, "not_found");
		if (targetInfo.kind === "events") {
			if (request.method !== "GET" || target.search !== "") throw new HttpError(request.method === "GET" ? 400 : 405, request.method === "GET" ? "bad_request" : "method_not_allowed");
			this.openExtensionEventStream(request, response, authorization);
			return;
		}
		if (targetInfo.kind === "manifest") {
			if (request.method !== "GET" && request.method !== "HEAD") throw new HttpError(405, "method_not_allowed");
			const operation = this.allocateRequest(authorization, response, {});
			try {
				operation.signal.throwIfAborted();
				const customRevision = async (file, fallback) => {
					let source;
					try {
						source = await readFile(file, { signal: operation.signal });
					} catch (error) {
						if (error.code !== "ENOENT") throw error;
						source = Buffer.from(fallback);
					}
					if (source.byteLength > 262144) throw new HttpError(413, "payload_too_large");
					return createHash("sha256").update(source).digest("hex");
				};
				const [scriptRevision, styleRevision] = await Promise.all([customRevision(this.config.customScriptFile, CUSTOM_SCRIPT_FALLBACK), customRevision(this.config.customCssFile, CUSTOM_STYLE_FALLBACK)]);
				const body = Buffer.from(JSON.stringify({
					protocol: 1,
					extensions: extensions.manifest(),
					legacy: {
						scriptRevision,
						styleRevision
					}
				}));
				const etag = `"${createHash("sha256").update(body).update(extensions.contentDigest()).digest("hex")}"`;
				if (matchesIfNoneMatch(headerValue(request.headers, "if-none-match"), etag)) {
					setSecurityHeaders(response, this.tlsEnabled);
					response.writeHead(304, { ETag: etag });
					response.end();
					return;
				}
				setSecurityHeaders(response, this.tlsEnabled);
				response.writeHead(200, {
					"Content-Type": "application/json; charset=utf-8",
					"Content-Length": body.byteLength,
					ETag: etag
				});
				if (request.method === "HEAD") response.end();
				else response.end(body);
				return;
			} finally {
				operation.release();
			}
		}
		if (targetInfo.kind === "script" || targetInfo.kind === "style" || targetInfo.kind === "asset") {
			if (request.method !== "GET" && request.method !== "HEAD") throw new HttpError(405, "method_not_allowed");
			const generation = extensionGeneration(new URLSearchParams(target.search).get("generation") ?? void 0);
			const operation = this.allocateRequest(authorization, response, {});
			try {
				const file = targetInfo.kind === "script" ? await extensions.readClientFile(targetInfo.id, "script", operation.signal, generation) : targetInfo.kind === "style" ? await extensions.readClientFile(targetInfo.id, "style", operation.signal, generation) : await extensions.readAsset(targetInfo.id, targetInfo.path ?? "", operation.signal, generation);
				const etag = `"${file.digest}"`;
				if (matchesIfNoneMatch(headerValue(request.headers, "if-none-match"), etag)) {
					setSecurityHeaders(response, this.tlsEnabled);
					response.writeHead(304, { ETag: etag });
					response.end();
					return;
				}
				const contentType = targetInfo.kind === "script" ? "text/javascript; charset=utf-8" : targetInfo.kind === "style" ? "text/css; charset=utf-8" : extensionContentType(targetInfo.path ?? "");
				setSecurityHeaders(response, this.tlsEnabled);
				response.writeHead(200, {
					"Content-Type": contentType,
					"Content-Length": file.body.byteLength,
					ETag: etag
				});
				if (request.method === "HEAD") response.end();
				else response.end(file.body);
				return;
			} finally {
				operation.release();
			}
		}
		if (targetInfo.kind === "action") {
			if (request.method !== "POST") throw new HttpError(405, "method_not_allowed");
			const maximum = 1048576;
			assertBoundedContentLength(request, maximum);
			const generation = extensionGeneration(headerValue(request.headers, EXTENSION_GENERATION_HEADER));
			const operation = this.allocateRequest(authorization, response, {});
			const abort = new AbortController();
			response.once("close", () => {
				operation.release();
				abort.abort();
			});
			const generationSignal = extensions.signal(targetInfo.id, generation);
			const onGenerationAbort = () => {
				abort.abort();
				if (!response.destroyed) response.destroy();
			};
			generationSignal?.addEventListener("abort", onGenerationAbort, { once: true });
			try {
				const body = await readJsonObject(request, maximum);
				const result = await extensions.invoke(targetInfo.id, targetInfo.action, body, {
					signal: abort.signal,
					deviceId: authorization.deviceId
				}, generation);
				if (isPreparedJson(result)) {
					if (result.bytes.byteLength > 4194304) throw new MobileExtensionError("extension_result_too_large", "extension result is too large", 500);
					if (!response.headersSent && !response.destroyed) {
						const body = Buffer.concat([result.bytes, Buffer.from("\n")]);
						setSecurityHeaders(response, this.tlsEnabled);
						response.writeHead(200, {
							"Content-Type": "application/json; charset=utf-8",
							"Content-Length": body.byteLength
						});
						response.end(body);
					}
				} else {
					let serialized;
					try {
						serialized = Buffer.from(JSON.stringify(result));
					} catch {
						throw new MobileExtensionError("extension_failed", "extension action failed", 500);
					}
					if (serialized.byteLength > 4194304) throw new MobileExtensionError("extension_result_too_large", "extension result is too large", 500);
					sendJson(response, 200, result, this.tlsEnabled);
				}
			} finally {
				generationSignal?.removeEventListener("abort", onGenerationAbort);
				abort.abort();
				operation.release();
			}
			return;
		}
		if (targetInfo.kind === "route") {
			const method = request.method ?? "GET";
			if (![
				"GET",
				"HEAD",
				"POST",
				"PUT",
				"PATCH",
				"DELETE"
			].includes(method)) throw new HttpError(405, "method_not_allowed");
			const hasBody = method !== "GET" && method !== "HEAD";
			if (hasBody) assertBoundedContentLength(request, this.config.maxBodyBytes);
			const generation = extensionGeneration(headerValue(request.headers, EXTENSION_GENERATION_HEADER));
			const operation = this.allocateRequest(authorization, response, {});
			const abort = new AbortController();
			response.once("close", () => {
				operation.release();
				abort.abort();
			});
			const generationSignal = extensions.signal(targetInfo.id, generation);
			const onGenerationAbort = () => {
				abort.abort();
				if (!response.destroyed) response.destroy();
			};
			generationSignal?.addEventListener("abort", onGenerationAbort, { once: true });
			try {
				const e2eSession = headerValue(request.headers, E2E_HEADER_SESSION);
				let body = hasBody ? await readBoundedBody(request, this.config.maxBodyBytes) : Buffer.alloc(0);
				let sealResponse;
				if (e2eSession !== void 0) {
					if (hasBody) {
						let parsedEnvelope;
						try {
							parsedEnvelope = JSON.parse(body.toString("utf8"));
						} catch {
							throw new HttpError(400, "e2e_envelope_invalid");
						}
						let opened;
						try {
							const envelope = isSealedBody(parsedEnvelope) ? parsedEnvelope.dsh_e2e : parsedEnvelope;
							opened = this.e2e.openRequest(authorization.deviceId, e2eSession, envelope);
						} catch {
							throw new HttpError(400, "e2e_open_failed");
						}
						body = opened.plaintext;
						sealResponse = opened.seal;
					} else try {
						sealResponse = this.e2e.openResponseOnly(authorization.deviceId, e2eSession).seal;
					} catch {
						throw new HttpError(400, "e2e_open_failed");
					}
				}
				const parsed = new URL(target.raw, this.address().origin);
				const routeRequest = {
					method,
					pathname: targetInfo.path,
					query: parsed.searchParams,
					headers: extensionRequestHeaders(request.headers),
					body,
					signal: abort.signal,
					deviceId: authorization.deviceId
				};
				let result = await extensions.route(targetInfo.id, method, targetInfo.path, routeRequest, generation);
				if (sealResponse !== void 0 && (result.contentType ?? "").startsWith("application/json") && (typeof result.body === "string" || result.body instanceof Uint8Array)) {
					const plaintext = typeof result.body === "string" ? Buffer.from(result.body) : Buffer.from(result.body);
					if (plaintext.byteLength > 4194304) throw new MobileExtensionError("extension_result_too_large", "extension response is too large", 500);
					const envelope = sealResponse(plaintext);
					result = {
						...result,
						headers: {
							...result.headers ?? {},
							[E2E_HEADER_SEALED]: "1"
						},
						body: JSON.stringify(sealedBody(envelope))
					};
				}
				await this.sendExtensionResponse(response, result, request.method === "HEAD");
			} finally {
				generationSignal?.removeEventListener("abort", onGenerationAbort);
				abort.abort();
				operation.release();
			}
		}
	}
	async sendExtensionResponse(response, result, head) {
		try {
			const status = result.status ?? 200;
			if (!Number.isSafeInteger(status) || status < 200 || status > 599) throw new MobileExtensionError("invalid_route_response", "extension returned an invalid HTTP status", 500);
			const contentType = result.contentType ?? "application/octet-stream";
			if (contentType.length > 1024 || !/^[\x20-\x7e]+$/u.test(contentType) || !/^[\w!#$&+.^-]+\/[\w!#$&+.^-]+(?:;[\x20-\x7e]*)?$/u.test(contentType)) throw new MobileExtensionError("invalid_route_response", "extension returned an invalid content type", 500);
			const safeHeaders = {};
			for (const [name, value] of Object.entries(result.headers ?? {})) {
				if (!/^(?:content-disposition|cache-control|etag)$/iu.test(name) || /[\r\n]/u.test(value)) continue;
				safeHeaders[name] = value;
			}
			setSecurityHeaders(response, this.tlsEnabled);
			if (typeof result.body === "string" || result.body instanceof Uint8Array) {
				const body = typeof result.body === "string" ? Buffer.from(result.body) : Buffer.from(result.body);
				if (body.byteLength > 4194304) throw new MobileExtensionError("extension_result_too_large", "extension response is too large", 500);
				response.writeHead(status, {
					...safeHeaders,
					"Content-Type": contentType,
					"Content-Length": body.byteLength
				});
				if (head) response.end();
				else response.end(body);
				return;
			}
			response.writeHead(status, {
				...safeHeaders,
				"Content-Type": contentType
			});
			if (head) {
				result.body.destroy();
				response.end();
				return;
			}
		} catch (error) {
			disposeLateExtensionResponse(result);
			throw error;
		}
		await pipeline(result.body, new ByteLimitTransform(4194304), response);
	}
	/** Exchange DSH's process-local launch token for an authority-bound cookie kept inside this gateway. */
	resolveUpstreamAuthenticatedUrl() {
		const source = this.upstreamAuthSource;
		return typeof source === "function" ? source() : source;
	}
	async upstreamCookieHeader() {
		if (this.resolveUpstreamAuthenticatedUrl() === void 0) return void 0;
		if (this.upstreamCookie !== void 0 && this.upstreamCookieExpiresAt > Date.now() + UPSTREAM_AUTH_REFRESH_MARGIN_MS) return this.upstreamCookie;
		if (this.upstreamCookieTask !== void 0) return this.upstreamCookieTask;
		const task = this.exchangeUpstreamCookie();
		this.upstreamCookieTask = task;
		try {
			return await task;
		} finally {
			if (this.upstreamCookieTask === task) this.upstreamCookieTask = void 0;
		}
	}
	async exchangeUpstreamCookie() {
		const authenticatedUrl = this.resolveUpstreamAuthenticatedUrl();
		if (authenticatedUrl === void 0) throw new HttpError(502, "upstream_unavailable");
		let target;
		try {
			target = new URL(authenticatedUrl);
		} catch {
			throw new HttpError(502, "upstream_unavailable");
		}
		if (target.origin !== this.config.upstreamOrigin.origin || target.pathname !== "/" || target.hash !== "" || target.search === "") throw new HttpError(502, "upstream_unavailable");
		try {
			const proxied = await new Promise((resolve, reject) => {
				const upstreamRequest = request({
					protocol: "http:",
					hostname: stripIpv6Brackets(this.config.upstreamOrigin.hostname),
					port: Number(this.config.upstreamOrigin.port),
					method: "GET",
					path: `${target.pathname}${target.search}`,
					headers: {
						host: this.config.upstreamOrigin.host,
						accept: "text/html",
						"accept-encoding": "identity",
						"sec-fetch-mode": "same-origin"
					},
					agent: false
				});
				this.upstreamAuthRequest = upstreamRequest;
				upstreamRequest.setTimeout(this.config.upstreamTimeoutMs, () => {
					upstreamRequest.destroy(new HttpError(504, "upstream_timeout"));
				});
				upstreamRequest.once("response", resolve);
				upstreamRequest.once("error", reject);
				upstreamRequest.end();
			});
			await new Promise((resolve, reject) => {
				proxied.once("end", resolve);
				proxied.once("error", reject);
				proxied.resume();
			});
			const setCookie = proxied.headers["set-cookie"]?.[0];
			const pair = setCookie?.split(";", 1)[0];
			const maxAgeText = setCookie === void 0 ? void 0 : /(?:^|;\s*)Max-Age=(\d+)(?:;|$)/iu.exec(setCookie)?.[1];
			const maxAgeSeconds = maxAgeText === void 0 ? NaN : Number(maxAgeText);
			const expiresAt = Date.now() + maxAgeSeconds * 1e3;
			if (proxied.statusCode !== 303 || pair === void 0 || pair.length > 4096 || !UPSTREAM_COOKIE_PAIR.test(pair) || !Number.isSafeInteger(expiresAt) || maxAgeSeconds <= 0) throw new HttpError(502, "upstream_unavailable");
			this.upstreamCookie = pair;
			this.upstreamCookieExpiresAt = expiresAt;
			return pair;
		} catch (error) {
			if (error instanceof HttpError) throw error;
			throw new HttpError(502, "upstream_unavailable");
		} finally {
			this.upstreamAuthRequest?.destroy();
			this.upstreamAuthRequest = void 0;
		}
	}
	/** List installed modules and resolve the next-open selection.
	* @param deviceId - Authenticated device identity; omitted for computer defaults.
	* @param callerSignal - Cancels catalog fetching when the admin request closes.
	* @returns The installed catalog and effective module selection.
	*/
	describeClientModules(deviceId, callerSignal) {
		return this.clientModulePreferenceOperation("describe", void 0, deviceId, callerSignal);
	}
	/** Persist a validated device override or computer default.
	* @param excluded - Untrusted module IDs to validate against the current boot graph.
	* @param deviceId - Authenticated device identity; omitted for computer defaults.
	* @param callerSignal - Cancels fetching and validation, not an atomic write already started.
	* @returns The catalog and saved selection without reloading clients.
	*/
	configureClientModules(excluded, deviceId, callerSignal) {
		return this.clientModulePreferenceOperation("configure", excluded, deviceId, callerSignal);
	}
	/** Reset one override without reloading connected clients.
	* @param deviceId - Authenticated device identity; omitted to reset computer defaults.
	* @param callerSignal - Cancels fetching and validation, not an atomic write already started.
	* @returns The catalog and inherited selection.
	*/
	resetClientModules(deviceId, callerSignal) {
		return this.clientModulePreferenceOperation("reset", void 0, deviceId, callerSignal);
	}
	async clientModulePreferenceOperation(kind, excluded, deviceId, callerSignal) {
		if (this.closing || !this.started) throw new HttpError(503, "unavailable");
		const controller = new AbortController();
		const abort = () => controller.abort();
		if (callerSignal?.aborted === true) controller.abort();
		callerSignal?.addEventListener("abort", abort, { once: true });
		this.clientModuleOperations.add(controller);
		const task = (async () => {
			let html = "";
			const validate = async (selection) => {
				html = (await this.fetchAuthenticatedUpstreamIndex(controller.signal)).html;
				try {
					parseMobileBootPlan(html, selection);
				} catch (error) {
					if (error instanceof ExcludedClientModulesError) throw new ClientModuleConflictError(error.message);
					throw new HttpError(502, "upstream_unavailable");
				}
				controller.signal.throwIfAborted();
			};
			let selection;
			if (kind === "configure") {
				let ids;
				try {
					ids = parseExcludedClientModules(excluded);
				} catch {
					throw new HttpError(400, "excluded_client_modules_invalid");
				}
				selection = await this.clientModulePreferences.configure(ids, deviceId, validate);
			} else if (kind === "reset") selection = await this.clientModulePreferences.reset(deviceId, validate);
			else {
				html = (await this.fetchAuthenticatedUpstreamIndex(controller.signal)).html;
				selection = await this.clientModulePreferences.read(deviceId);
			}
			controller.signal.throwIfAborted();
			try {
				const plan = parseMobileBootPlan(html);
				return Object.freeze({
					entries: describeMobileClientModules(html),
					...selection,
					...plan.batches === void 0 ? {
						excludedClientModules: Object.freeze([]),
						defaultExcludedClientModules: Object.freeze([])
					} : {},
					reloadRequired: true
				});
			} catch (error) {
				if (error instanceof HttpError) throw error;
				throw new HttpError(502, "upstream_unavailable");
			}
		})();
		this.clientModuleTasks.add(task);
		try {
			return await task;
		} finally {
			callerSignal?.removeEventListener("abort", abort);
			this.clientModuleOperations.delete(controller);
			this.clientModuleTasks.delete(task);
		}
	}
	async fetchAuthenticatedUpstreamIndex(signal, incoming) {
		signal.throwIfAborted();
		let upstreamRequest;
		const abort = () => {
			upstreamRequest?.destroy(requestAbortedError());
		};
		signal.addEventListener("abort", abort, { once: true });
		try {
			const headers = incoming === void 0 ? {
				host: this.config.upstreamOrigin.host,
				accept: "text/html",
				"accept-encoding": "identity"
			} : sanitizeRequestHeaders$1(incoming, this.config.upstreamOrigin);
			const upstreamCookie = await waitForRequestTask(this.upstreamCookieHeader(), signal);
			signal.throwIfAborted();
			if (upstreamCookie !== void 0) headers.cookie = upstreamCookie;
			headers["accept-encoding"] = "identity";
			delete headers["if-none-match"];
			delete headers["if-modified-since"];
			const proxied = await new Promise((resolve, reject) => {
				upstreamRequest = request({
					protocol: "http:",
					hostname: stripIpv6Brackets(this.config.upstreamOrigin.hostname),
					port: Number(this.config.upstreamOrigin.port),
					method: "GET",
					path: incoming?.url ?? "/",
					headers,
					agent: false
				});
				upstreamRequest.setTimeout(this.config.upstreamTimeoutMs, () => {
					upstreamRequest?.destroy(new HttpError(504, "upstream_timeout"));
				});
				upstreamRequest.once("response", resolve);
				upstreamRequest.once("error", reject);
				upstreamRequest.end();
			});
			if (proxied.statusCode !== 200) throw new HttpError(502, "upstream_unavailable");
			const chunks = [];
			let bytes = 0;
			for await (const chunk of proxied) {
				const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
				bytes += buffer.byteLength;
				if (bytes > 4194304) throw new HttpError(502, "upstream_unavailable");
				chunks.push(buffer);
			}
			signal.throwIfAborted();
			return {
				html: Buffer.concat(chunks).toString("utf8"),
				headers: proxied.headers
			};
		} catch (error) {
			if (signal.aborted || error instanceof HttpError) throw error;
			throw new HttpError(502, "upstream_unavailable");
		} finally {
			signal.removeEventListener("abort", abort);
			upstreamRequest?.destroy();
		}
	}
	async proxyMobileIndex(request, response, authorization, stockFrontend = false) {
		const holder = {};
		const operation = this.allocateRequest(authorization, response, holder);
		const onClose = () => {
			operation.abort();
			operation.release();
		};
		response.once("close", onClose);
		try {
			const index = await this.fetchAuthenticatedUpstreamIndex(operation.signal, request);
			let body;
			if (stockFrontend) body = Buffer.from(ensureMobileGatewayMarker(index.html));
			else {
				const preference = await this.clientModulePreferences.read(authorization.deviceId);
				const excludedClientModules = preference.excludedClientModules;
				try {
					const html = index.html;
					const plan = parseMobileBootPlan(html, excludedClientModules);
					const options = plan.rewrittenBatchEntries === void 0 ? { excludedClientModules } : {
						...await this.resolveMobileBootSizes(plan.rewrittenBatchEntries.flatMap((batch) => batch.entries), operation.signal),
						excludedClientModules
					};
					const cookies = browserAuthCookies(request.headers.cookie);
					const csrfCookie = this.tlsEnabled && cookies.has("__Host-dsh_ma_session") ? HOST_CSRF_COOKIE : CSRF_COOKIE;
					const rewritten = rewriteMobileIndexWithBatch(html, {
						...options,
						csrfCookie
					});
					for (const batch of rewritten.batches) this.rememberMobileBootBatch(batch);
					body = Buffer.from(rewritten.html);
				} catch (error) {
					if (error instanceof ExcludedClientModulesError) {
						const detail = error.message.replace(/[\r\n]/gu, " ").slice(0, 512);
						if (detail !== this.lastModuleExclusionError) {
							this.lastModuleExclusionError = detail;
							process.emitWarning(detail, { code: "DSH_MOBILE_MODULE_EXCLUSION_INVALID" });
						}
						if (preference.source === "device" || preference.source === "computer") {
							operation.signal.throwIfAborted();
							const locale = resolveAuthPageLocale(headerValue(request.headers, "accept-language"));
							const recovery = Buffer.from(renderClientModuleRecoveryPage(locale));
							setSecurityHeaders(response, this.tlsEnabled);
							response.writeHead(200, {
								"Content-Type": "text/html; charset=utf-8",
								"Content-Length": recovery.byteLength
							});
							response.end(recovery);
							return;
						}
						sendJson(response, 409, {
							error: "excluded_client_modules_invalid",
							detail
						}, this.tlsEnabled);
						return;
					}
					throw new HttpError(502, "upstream_unavailable");
				}
			}
			operation.signal.throwIfAborted();
			const headers = sanitizeResponseHeaders$1(index.headers, this.config.upstreamOrigin);
			delete headers["content-length"];
			delete headers["content-encoding"];
			delete headers.etag;
			setSecurityHeaders(response, this.tlsEnabled, "proxied");
			response.writeHead(200, {
				...headers,
				"Content-Type": "text/html; charset=utf-8",
				"Content-Length": body.byteLength
			});
			response.end(body);
		} catch (error) {
			holder.request?.destroy();
			if (error instanceof HttpError) throw error;
			if (response.headersSent) response.destroy();
			else throw new HttpError(502, "upstream_unavailable");
		} finally {
			response.removeListener("close", onClose);
			operation.release();
		}
	}
	rememberMobileBootBatch(plan) {
		const existing = this.mobileBootBatches.get(plan.key);
		this.mobileBootBatches.delete(plan.key);
		this.mobileBootBatches.set(plan.key, existing ?? { plan });
		while (this.mobileBootBatches.size > MAX_MOBILE_BOOT_BATCHES) {
			const oldest = this.mobileBootBatches.keys().next().value;
			if (oldest === void 0) break;
			this.mobileBootBatches.get(oldest)?.assembly?.controller.abort();
			this.mobileBootBatches.delete(oldest);
		}
	}
	/**
	* Determine which layout-batch entries can share a merged boot batch and which
	* must pass through. An entry at or above the per-entry cap, or one whose size
	* could not be probed, keeps its own upstream `/plugins` row: a merged batch
	* cannot carry it, and an unknown bundle must not risk the whole batch.
	*/
	async resolveMobileBootSizes(planEntries, signal) {
		const sizes = /* @__PURE__ */ new Map();
		const passThrough = /* @__PURE__ */ new Set();
		const candidates = planEntries.filter((entry) => entry.id !== MOBILE_LAYOUT_MODULE && upstreamPluginBundleUrl(entry.url, this.config.upstreamOrigin) !== void 0);
		let cursor = 0;
		const worker = async () => {
			while (cursor < candidates.length) {
				signal?.throwIfAborted();
				const index = cursor++;
				const source = candidates[index].url;
				const size = await this.upstreamBundleSize(source, signal);
				if (size === void 0 || size >= MAX_MOBILE_BOOT_ENTRY_BYTES) passThrough.add(source);
				else sizes.set(source, size);
			}
		};
		await Promise.all(Array.from({ length: Math.min(8, candidates.length) }, worker));
		return {
			sizes,
			passThrough
		};
	}
	/**
	* Measure one upstream bundle by reading its body. The upstream serves
	* `/plugins` bundles as chunked streams without a Content-Length, so a probe
	* counts bytes; it aborts instantly past the per-entry cap. Measurements are
	* cached for a short window.
	*/
	async upstreamBundleSize(source, signal) {
		signal?.throwIfAborted();
		const target = upstreamPluginBundleUrl(source, this.config.upstreamOrigin);
		if (target === void 0) return void 0;
		const cached = this.bootEntrySizeCache.get(source);
		if (cached !== void 0 && Date.now() - cached.at < MOBILE_BOOT_SIZE_CACHE_TTL_MS) return cached.size;
		let upstreamRequest;
		const abort = () => {
			upstreamRequest?.destroy(requestAbortedError());
		};
		signal?.addEventListener("abort", abort, { once: true });
		try {
			const upstreamCookie = signal === void 0 ? await this.upstreamCookieHeader() : await waitForRequestTask(this.upstreamCookieHeader(), signal);
			signal?.throwIfAborted();
			const proxied = await new Promise((resolve, reject) => {
				upstreamRequest = request({
					protocol: "http:",
					hostname: stripIpv6Brackets(this.config.upstreamOrigin.hostname),
					port: Number(this.config.upstreamOrigin.port),
					method: "GET",
					path: `${target.pathname}${target.search}`,
					headers: {
						host: this.config.upstreamOrigin.host,
						accept: "text/javascript",
						"accept-encoding": "identity",
						[MOBILE_BOOT_SIZE_PROBE_HEADER]: "1",
						...upstreamCookie === void 0 ? {} : { cookie: upstreamCookie }
					},
					agent: false
				});
				upstreamRequest.setTimeout(this.config.upstreamTimeoutMs, () => {
					upstreamRequest?.destroy(upstreamTimeoutError());
				});
				upstreamRequest.once("response", resolve);
				upstreamRequest.once("error", reject);
				upstreamRequest.end();
			});
			if (proxied.statusCode !== 200) {
				proxied.resume();
				return;
			}
			const size = await new Promise((resolve, reject) => {
				let bytes = 0;
				proxied.on("data", (chunk) => {
					bytes += chunk.length;
					if (bytes > MAX_MOBILE_BOOT_ENTRY_BYTES) {
						proxied.destroy();
						resolve(void 0);
					}
				});
				proxied.once("end", () => resolve(bytes));
				proxied.once("error", reject);
			});
			if (size === void 0) return void 0;
			this.bootEntrySizeCache.set(source, {
				size,
				at: Date.now()
			});
			return size;
		} catch (error) {
			if (signal?.aborted === true) throw error;
			return;
		} finally {
			signal?.removeEventListener("abort", abort);
			upstreamRequest?.destroy();
		}
	}
	async serveMobileBootBatch(key, request, response, authorization) {
		if (request.method !== "GET" && request.method !== "HEAD") throw new HttpError(405, "method_not_allowed");
		const stored = this.mobileBootBatches.get(key);
		if (stored === void 0) throw new HttpError(404, "not_found");
		const operation = this.allocateRequest(authorization, response, {});
		response.once("close", operation.abort);
		try {
			const layoutStat = await stat(this.config.mobileLayoutFile);
			if (stored.body === void 0 || stored.etag === void 0 || stored.layoutMtimeMs !== layoutStat.mtimeMs) {
				operation.signal.throwIfAborted();
				await waitForRequestTask((stored.assembly ?? this.startMobileBootBatchAssembly(stored, layoutStat.mtimeMs)).task, operation.signal);
			}
			const compressed = acceptsGzip(request.headers["accept-encoding"]);
			const assembled = stored.body;
			if (assembled === void 0) throw new HttpError(502, "upstream_unavailable");
			const body = compressed ? stored.gzipBody ??= await gzipBuffer(assembled) : assembled;
			const etag = `"${compressed ? `${stored.etag}-gzip` : stored.etag}"`;
			const headers = {
				"Content-Type": "text/javascript; charset=utf-8",
				"Content-Length": body.byteLength,
				"Cache-Control": "private, no-cache",
				ETag: etag
			};
			if (compressed) headers["Content-Encoding"] = "gzip";
			addVaryAcceptEncoding(headers);
			if (matchesIfNoneMatch(headerValue(request.headers, "if-none-match"), etag)) {
				setSecurityHeaders(response, this.tlsEnabled);
				response.writeHead(304, {
					ETag: etag,
					"Cache-Control": "private, no-cache",
					Vary: String(headers.vary)
				});
				response.end();
				return;
			}
			setSecurityHeaders(response, this.tlsEnabled);
			response.writeHead(200, headers);
			if (request.method === "HEAD") response.end();
			else response.end(body);
		} catch (error) {
			if (error.code === "ENOENT") throw new HttpError(503, "mobile_frontend_unavailable");
			throw error;
		} finally {
			response.removeListener("close", operation.abort);
			operation.release();
		}
	}
	startMobileBootBatchAssembly(stored, layoutMtimeMs) {
		const controller = new AbortController();
		const task = (async () => {
			const body = await this.assembleMobileBootBatch(stored.plan, controller.signal);
			stored.body = body;
			delete stored.gzipBody;
			stored.etag = createHash("sha256").update(body).digest("hex");
			stored.layoutMtimeMs = layoutMtimeMs;
			return body;
		})();
		const assembly = Object.freeze({
			controller,
			task
		});
		stored.assembly = assembly;
		task.then(() => {
			if (stored.assembly === assembly) delete stored.assembly;
		}, () => {
			if (stored.assembly === assembly) delete stored.assembly;
		});
		return assembly;
	}
	async assembleMobileBootBatch(plan, signal) {
		const bodies = new Array(plan.entries.length);
		let cursor = 0;
		const worker = async () => {
			while (cursor < plan.entries.length) {
				const index = cursor++;
				const entry = plan.entries[index];
				bodies[index] = entry.id === MOBILE_LAYOUT_MODULE ? await readFile(this.config.mobileLayoutFile, { signal }) : await this.readUpstreamClientBundleWithRetry(entry.url, signal);
				if (bodies[index].byteLength > MAX_MOBILE_BOOT_ENTRY_BYTES) throw new HttpError(502, "upstream_unavailable");
			}
		};
		await Promise.all(Array.from({ length: Math.min(3, plan.entries.length) }, worker));
		if (bodies.reduce((bytes, body) => bytes + body.byteLength + MOBILE_BOOT_SEPARATOR_BYTES, 0) > MAX_MOBILE_BOOT_BATCH_BYTES) throw new HttpError(502, "upstream_unavailable");
		return Buffer.concat(bodies.flatMap((body) => [body, Buffer.from("\n;\n")]));
	}
	/**
	* Read one upstream bundle, retrying transient connection failures.
	*
	* Assembling a batch fans out over every client entry, and the upstream
	* resets a fraction of those connections before sending a byte
	* (`read ECONNRESET`, recv=0) — randomly, on any entry, at any concurrency.
	* A single such reset used to fail the whole batch with 502
	* `upstream_unavailable`, surfacing in the browser as "bundle script
	* /mobile-access/mobile-boot/<hash>.js failed to load". Retrying recovers
	* every observed reset; a genuine upstream error still fails.
	*/
	async readUpstreamClientBundleWithRetry(source, signal) {
		for (let attempt = 1; attempt <= MOBILE_BOOT_UPSTREAM_ATTEMPTS; attempt++) {
			signal.throwIfAborted();
			try {
				return await this.readUpstreamClientBundle(source, signal);
			} catch (error) {
				if (signal.aborted) throw error;
				if (!isTransientUpstreamError(error)) throw error;
				if (attempt === MOBILE_BOOT_UPSTREAM_ATTEMPTS) throw new HttpError(502, "upstream_unavailable");
				await waitForAbortableDelay(MOBILE_BOOT_RETRY_DELAY_MS * attempt, signal);
			}
		}
		throw new HttpError(502, "upstream_unavailable");
	}
	async readUpstreamClientBundle(source, signal) {
		signal.throwIfAborted();
		const target = upstreamPluginBundleUrl(source, this.config.upstreamOrigin);
		if (target === void 0) throw new HttpError(502, "upstream_unavailable");
		let upstreamRequest;
		const aborted = () => {
			upstreamRequest?.destroy(/* @__PURE__ */ new Error("request aborted"));
		};
		signal.addEventListener("abort", aborted, { once: true });
		try {
			const upstreamCookie = await this.upstreamCookieHeader();
			signal.throwIfAborted();
			const proxied = await new Promise((resolve, reject) => {
				upstreamRequest = request({
					protocol: "http:",
					hostname: stripIpv6Brackets(this.config.upstreamOrigin.hostname),
					port: Number(this.config.upstreamOrigin.port),
					method: "GET",
					path: `${target.pathname}${target.search}`,
					headers: {
						host: this.config.upstreamOrigin.host,
						accept: "text/javascript",
						"accept-encoding": "identity",
						...upstreamCookie === void 0 ? {} : { cookie: upstreamCookie }
					},
					agent: false
				});
				upstreamRequest.setTimeout(this.config.upstreamTimeoutMs, () => {
					upstreamRequest?.destroy(upstreamTimeoutError());
				});
				upstreamRequest.once("response", resolve);
				upstreamRequest.once("error", reject);
				upstreamRequest.end();
			});
			if ((proxied.statusCode ?? 502) !== 200) throw new HttpError(502, "upstream_unavailable");
			const chunks = [];
			let bytes = 0;
			for await (const chunk of proxied) {
				const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
				bytes += buffer.byteLength;
				if (bytes > MAX_MOBILE_BOOT_ENTRY_BYTES) throw new HttpError(502, "upstream_unavailable");
				chunks.push(buffer);
			}
			return Buffer.concat(chunks);
		} catch (error) {
			if (error instanceof HttpError) throw error;
			if (signal.aborted || isTransientUpstreamError(error)) throw error;
			throw new HttpError(502, "upstream_unavailable");
		} finally {
			signal.removeEventListener("abort", aborted);
			upstreamRequest?.destroy();
		}
	}
	allocateRequest(authorization, response, upstream) {
		if (this.closing || response.destroyed || response.writableEnded) throw requestAbortedError();
		if (this.activeRequests.size >= this.config.maxActiveRequests) throw new HttpError(429, "busy");
		const id = this.nextOperationId++;
		const controller = new AbortController();
		const abort = () => {
			controller.abort();
			upstream.request?.destroy();
			if (!response.destroyed) response.destroy();
		};
		const timer = setTimeout(abort, Math.max(1, authorization.expiresAt - Date.now()));
		timer.unref();
		this.activeRequests.set(id, Object.freeze({
			...authorization,
			abort,
			timer
		}));
		return {
			id,
			signal: controller.signal,
			abort,
			release: () => {
				const entry = this.activeRequests.get(id);
				if (entry !== void 0) clearTimeout(entry.timer);
				this.activeRequests.delete(id);
			}
		};
	}
	/**
	* Proxy one request, retrying transient failures for plugin and asset GETs.
	* Only bodyless GETs can be replayed, before response headers reach the client.
	* One request slot and cancellation signal cover attempts and backoff together.
	* API requests and requests with bodies are forwarded once.
	*/
	async proxyHttp(request, response, authorization) {
		const declared = request.headers["content-length"];
		if (declared !== void 0 && (!/^\d+$/u.test(declared) || Number(declared) > this.config.maxBodyBytes)) throw new HttpError(413, "payload_too_large");
		const replayable = request.method === "GET" && request.headers["transfer-encoding"] === void 0 && (declared === void 0 || Number(declared) === 0) && (request.url?.split("?", 1)[0]?.startsWith("/plugins/") === true || request.url?.split("?", 1)[0]?.startsWith("/assets/") === true);
		const holder = {};
		const operation = this.allocateRequest(authorization, response, holder);
		const onClose = () => {
			operation.release();
			operation.abort();
		};
		response.once("close", onClose);
		if (replayable) request.resume();
		try {
			const attempts = replayable ? MOBILE_BOOT_UPSTREAM_ATTEMPTS : 1;
			for (let attempt = 1; attempt <= attempts; attempt++) {
				operation.signal.throwIfAborted();
				try {
					await this.proxyHttpOnce(request, response, holder, operation.signal, replayable);
					return;
				} catch (error) {
					if (operation.signal.aborted || response.destroyed) return;
					if (response.headersSent) {
						response.destroy();
						return;
					}
					if (error instanceof HttpError || !isTransientUpstreamError(error)) throw error instanceof HttpError ? error : new HttpError(502, "upstream_unavailable");
					if (attempt === attempts) throw new HttpError(502, "upstream_unavailable");
					await waitForAbortableDelay(MOBILE_BOOT_RETRY_DELAY_MS * attempt, operation.signal);
				}
			}
		} catch (error) {
			if (!operation.signal.aborted) throw error;
		} finally {
			response.removeListener("close", onClose);
			operation.release();
		}
	}
	async proxyHttpOnce(request$3, response, holder, signal, replayable) {
		let bodyDone;
		try {
			const upstreamHeaders = sanitizeRequestHeaders$1(request$3, this.config.upstreamOrigin);
			if (request$3.headers["transfer-encoding"] !== void 0) upstreamHeaders["transfer-encoding"] = request$3.headers["transfer-encoding"];
			const upstreamCookie = await this.upstreamCookieHeader();
			signal.throwIfAborted();
			if (upstreamCookie !== void 0) upstreamHeaders.cookie = upstreamCookie;
			const proxied = await new Promise((resolve, reject) => {
				const upstreamRequest = request({
					protocol: "http:",
					hostname: stripIpv6Brackets(this.config.upstreamOrigin.hostname),
					port: Number(this.config.upstreamOrigin.port),
					method: request$3.method,
					path: request$3.url,
					headers: upstreamHeaders,
					agent: false
				});
				holder.request = upstreamRequest;
				upstreamRequest.setTimeout(this.config.upstreamTimeoutMs, () => {
					upstreamRequest.destroy(new HttpError(504, "upstream_timeout"));
				});
				const pathname = parseRequestTarget(request$3.url).decodedPathname;
				if (pathname === "/api" || pathname.startsWith("/api/")) upstreamRequest.once("finish", () => {
					upstreamRequest.setTimeout(this.config.upstreamApiTimeoutMs);
				});
				upstreamRequest.once("response", resolve);
				upstreamRequest.once("error", reject);
				if (replayable) upstreamRequest.end();
				else {
					bodyDone = pipeline(request$3, new ByteLimitTransform(this.config.maxBodyBytes), upstreamRequest);
					bodyDone.catch(reject);
				}
			});
			setSecurityHeaders(response, this.tlsEnabled, "proxied");
			const headers = sanitizeResponseHeaders$1(proxied.headers, this.config.upstreamOrigin);
			const statusCode = proxied.statusCode ?? 502;
			this.httpFailures.recordUpstream(request$3.method, request$3.url?.split("?", 1)[0] ?? "", statusCode);
			const cacheControl = revisionedStaticCacheControl(request$3, statusCode);
			if (cacheControl !== void 0) headers["cache-control"] = cacheControl;
			const compressible = canCompressResponse(request$3, proxied);
			const compressed = compressible && acceptsGzip(request$3.headers["accept-encoding"]);
			if (compressible) addVaryAcceptEncoding(headers);
			if (compressed) {
				delete headers["accept-ranges"];
				delete headers["content-length"];
				const etag = weakenEntityTag(proxied.headers.etag);
				if (etag === void 0) delete headers.etag;
				else headers.etag = etag;
				headers["content-encoding"] = "gzip";
			} else if (statusCode === 304 && (request$3.method === "GET" || request$3.method === "HEAD") && request$3.headers.range === void 0 && (request$3.url?.split("?", 1)[0]?.startsWith("/plugins/") === true || request$3.url?.split("?", 1)[0]?.startsWith("/assets/") === true)) {
				if (proxied.headers["content-encoding"] === void 0 && acceptsGzip(request$3.headers["accept-encoding"])) {
					delete headers["content-length"];
					delete headers["accept-ranges"];
					const etag = weakenEntityTag(proxied.headers.etag);
					if (etag === void 0) delete headers.etag;
					else headers.etag = etag;
				}
				addVaryAcceptEncoding(headers);
			}
			response.writeHead(statusCode, headers);
			await Promise.all([bodyDone, compressed && request$3.method !== "HEAD" ? pipeline(proxied, createGzip(), response) : pipeline(proxied, response)]);
		} catch (error) {
			holder.request?.destroy();
			await bodyDone?.catch(() => void 0);
			if (error instanceof HttpError) throw error;
			if (response.headersSent) response.destroy();
			throw error;
		} finally {
			delete holder.request;
		}
	}
	abortSessionResources(sessionKey) {
		for (const request of this.activeRequests.values()) if (request.sessionKey === sessionKey) request.abort();
		for (const socket of this.activeWebSockets.values()) if (socket.sessionKey === sessionKey) {
			socket.client.destroy();
			socket.upstream.destroy();
		}
	}
	broadcastExtensionChange() {
		if (this.closing) return;
		this.extensionEventRevision += 1;
		for (const listener of this.extensionEventListeners) listener(this.extensionEventRevision);
	}
	/** Fan a completed task to every phone holding this gateway's event stream. */
	broadcastTaskEvent(event) {
		if (this.closing) return;
		const payload = JSON.stringify({
			sessionId: String(event.sessionId),
			turn: Number(event.turn) || 0
		});
		for (const listener of this.taskEventListeners) listener(payload);
	}
	/** Notify only the device whose persistent credential was revoked by the Host. */
	broadcastDeviceRevoked(deviceId) {
		const listeners = this.deviceEventListeners.get(deviceId);
		if (listeners === void 0) return;
		const payload = JSON.stringify({ reason: "device_revoked" });
		for (const listener of [...listeners]) listener(payload);
	}
	pollLegacyCustomChanges() {
		if (this.extensionChangeTask !== void 0) return this.extensionChangeTask;
		const digestFile = async (path, fallback) => {
			try {
				const info = await stat(path);
				if (!info.isFile() || info.size > 262144) return `invalid:${String(info.size)}:${String(info.mtimeMs)}`;
				return createHash("sha256").update(await readFile(path)).digest("hex");
			} catch (error) {
				if (error.code === "ENOENT") return createHash("sha256").update(fallback).digest("hex");
				return `error:${String(error.code ?? "unknown")}`;
			}
		};
		const task = Promise.all([digestFile(this.config.customScriptFile, CUSTOM_SCRIPT_FALLBACK), digestFile(this.config.customCssFile, CUSTOM_STYLE_FALLBACK)]).then((parts) => {
			const next = createHash("sha256").update(parts.join("|")).digest("hex");
			if (this.legacyCustomDigest !== "" && next !== this.legacyCustomDigest) this.broadcastExtensionChange();
			this.legacyCustomDigest = next;
		}).finally(() => {
			if (this.extensionChangeTask === task) this.extensionChangeTask = void 0;
		});
		this.extensionChangeTask = task;
		return task;
	}
	openExtensionEventStream(request, response, authorization) {
		const operation = this.allocateRequest(authorization, response, {});
		let closed = false;
		let heartbeat;
		const close = () => {
			if (closed) return;
			closed = true;
			if (heartbeat !== void 0) clearInterval(heartbeat);
			this.extensionEventListeners.delete(send);
			this.taskEventListeners.delete(sendTask);
			const deviceListeners = this.deviceEventListeners.get(authorization.deviceId);
			deviceListeners?.delete(sendDevice);
			if (deviceListeners?.size === 0) this.deviceEventListeners.delete(authorization.deviceId);
			request.removeListener("aborted", close);
			response.removeListener("close", close);
			operation.release();
		};
		const send = (revision) => {
			if (closed || response.destroyed || response.writableEnded) return;
			response.write(`id: ${String(revision)}\nevent: extensions-changed\ndata: {\"revision\":${String(revision)}}\n\n`);
		};
		const sendTask = (payload) => {
			if (closed || response.destroyed || response.writableEnded) return;
			response.write(`event: task-notify\ndata: ${payload}\n\n`);
		};
		const sendDevice = (payload) => {
			if (closed || response.destroyed || response.writableEnded) return;
			response.write(`event: device-revoked\ndata: ${payload}\n\n`);
		};
		setSecurityHeaders(response, this.tlsEnabled);
		response.writeHead(200, {
			"Content-Type": "text/event-stream; charset=utf-8",
			"Cache-Control": "no-store",
			Connection: "keep-alive",
			"X-Accel-Buffering": "no"
		});
		response.write("retry: 2000\n: ready\n\n");
		this.extensionEventListeners.add(send);
		this.taskEventListeners.add(sendTask);
		const deviceListeners = this.deviceEventListeners.get(authorization.deviceId) ?? /* @__PURE__ */ new Set();
		deviceListeners.add(sendDevice);
		this.deviceEventListeners.set(authorization.deviceId, deviceListeners);
		heartbeat = setInterval(() => {
			if (!closed && !response.destroyed && !response.writableEnded) response.write(": heartbeat\n\n");
		}, EXTENSION_EVENT_HEARTBEAT_MS);
		heartbeat.unref();
		request.once("aborted", close);
		response.once("close", close);
	}
	async readUpgradeResponse(upstream, expectedAccept) {
		return new Promise((resolve, reject) => {
			let buffer = Buffer.alloc(0);
			const failed = (error) => {
				cleanup();
				reject(error);
			};
			const closed = () => {
				cleanup();
				reject(/* @__PURE__ */ new Error("upstream closed during WebSocket handshake"));
			};
			const data = (chunk) => {
				buffer = Buffer.concat([buffer, chunk]);
				const end = buffer.indexOf("\r\n\r\n");
				if (end < 0) {
					if (buffer.length >= MAX_HEADER_BYTES) failed(/* @__PURE__ */ new Error("upstream WebSocket headers are too large"));
					return;
				}
				if (end + 4 > MAX_HEADER_BYTES) {
					failed(/* @__PURE__ */ new Error("upstream WebSocket headers are too large"));
					return;
				}
				cleanup();
				const lines = buffer.subarray(0, end).toString("latin1").split("\r\n");
				if (lines.shift() !== "HTTP/1.1 101 Switching Protocols") {
					reject(/* @__PURE__ */ new Error("upstream refused WebSocket upgrade"));
					return;
				}
				const selected = /* @__PURE__ */ new Map();
				for (const line of lines) {
					const colon = line.indexOf(":");
					if (colon <= 0) {
						reject(/* @__PURE__ */ new Error("upstream returned malformed WebSocket headers"));
						return;
					}
					const name = line.slice(0, colon).trim().toLowerCase();
					const value = line.slice(colon + 1).trim();
					if (selected.has(name)) {
						reject(/* @__PURE__ */ new Error("upstream returned duplicate WebSocket headers"));
						return;
					}
					selected.set(name, value);
				}
				if (selected.get("upgrade")?.toLowerCase() !== "websocket" || !hasToken(selected.get("connection"), "upgrade") || selected.get("sec-websocket-accept") !== expectedAccept) {
					reject(/* @__PURE__ */ new Error("upstream returned an invalid WebSocket handshake"));
					return;
				}
				const output = [
					"HTTP/1.1 101 Switching Protocols",
					"Upgrade: websocket",
					"Connection: Upgrade",
					`Sec-WebSocket-Accept: ${expectedAccept}`
				];
				const protocol = selected.get("sec-websocket-protocol");
				const extensions = selected.get("sec-websocket-extensions");
				if (protocol !== void 0) output.push(`Sec-WebSocket-Protocol: ${protocol}`);
				if (extensions !== void 0) output.push(`Sec-WebSocket-Extensions: ${extensions}`);
				output.push("Referrer-Policy: no-referrer", "X-Content-Type-Options: nosniff", "", "");
				resolve({
					header: output.join("\r\n"),
					remainder: buffer.subarray(end + 4)
				});
			};
			const cleanup = () => {
				upstream.off("data", data);
				upstream.off("error", failed);
				upstream.off("close", closed);
			};
			upstream.on("data", data);
			upstream.once("error", failed);
			upstream.once("close", closed);
		});
	}
	/** Snapshot of rejected upgrade paths for the approval UI (newest first). */
	blockedUpgradePathReport() {
		return this.blockedUpgradeLog?.report() ?? [];
	}
	async handleUpgrade(request, client, head) {
		const target = parseRequestTarget(request.url);
		const policy = this.requirePolicy();
		assertExternalTrust(request, policy, false);
		if (!policy.acceptsOrigin(request.headers.origin)) throw new HttpError(403, "forbidden");
		if (!(WS_PATHS.has(target.decodedPathname) || (this.extraWebSocketPaths?.has(target.decodedPathname) ?? false))) {
			this.blockedUpgradeLog?.record(target.decodedPathname);
			throw new HttpError(404, "not_found");
		}
		if (request.method !== "GET" || headerValue(request.headers, "upgrade")?.toLowerCase() !== "websocket" || !hasToken(headerValue(request.headers, "connection"), "upgrade")) throw new HttpError(400, "bad_request");
		const key = headerValue(request.headers, "sec-websocket-key");
		if (key === void 0 || headerValue(request.headers, "sec-websocket-version") !== "13") throw new HttpError(400, "bad_request");
		let decodedKey;
		try {
			decodedKey = Buffer.from(key, "base64");
		} catch {
			throw new HttpError(400, "bad_request");
		}
		if (decodedKey.length !== 16 || decodedKey.toString("base64") !== key) throw new HttpError(400, "bad_request");
		let authorization = this.authorize(request);
		if (this.activeWebSockets.size >= this.config.maxWebSockets) throw new HttpError(429, "busy");
		const upstreamCookie = await this.upstreamCookieHeader();
		if (client.destroyed) return;
		authorization = this.authorize(request);
		if (this.activeWebSockets.size >= this.config.maxWebSockets) throw new HttpError(429, "busy");
		const compressed = this.config.websocketCompression.paths.includes(target.decodedPathname);
		const upstream = connect({
			host: stripIpv6Brackets(this.config.upstreamOrigin.hostname),
			port: Number(this.config.upstreamOrigin.port)
		});
		client.pause();
		const id = this.nextOperationId++;
		const closeBoth = () => {
			client.destroy();
			upstream.destroy();
		};
		client.on("error", closeBoth);
		upstream.on("error", closeBoth);
		const timer = setTimeout(closeBoth, Math.max(1, authorization.expiresAt - Date.now()));
		timer.unref();
		const record = Object.freeze({
			...authorization,
			client,
			upstream,
			timer
		});
		this.activeWebSockets.set(id, record);
		const cleanup = () => {
			if (compressed && (!client.destroyed || !upstream.destroyed)) return;
			const active = this.activeWebSockets.get(id);
			if (active !== void 0) clearTimeout(active.timer);
			this.activeWebSockets.delete(id);
		};
		client.once("close", () => {
			if (!compressed) upstream.destroy();
			cleanup();
		});
		upstream.once("close", () => {
			if (!compressed) client.destroy();
			cleanup();
		});
		upstream.setTimeout(this.config.upstreamTimeoutMs, closeBoth);
		try {
			if (compressed) {
				const compressionTarget = new URL(this.config.upstreamOrigin.href);
				compressionTarget.pathname = target.pathname;
				compressionTarget.search = target.search;
				await bridgeCompressedWebSocket(request, client, upstream, head, compressionTarget, upstreamCookie, this.config.websocketCompression, this.config.upstreamTimeoutMs);
				return;
			}
			await new Promise((resolve, reject) => {
				const connected = () => {
					upstream.off("error", failed);
					resolve();
				};
				const failed = (error) => {
					upstream.off("connect", connected);
					reject(error);
				};
				upstream.once("connect", connected);
				upstream.once("error", failed);
			});
			const requestLines = [
				`GET ${target.raw} HTTP/1.1`,
				`Host: ${this.config.upstreamOrigin.host}`,
				"Upgrade: websocket",
				"Connection: Upgrade",
				`Origin: ${this.config.upstreamOrigin.origin}`,
				"Sec-Fetch-Site: same-origin",
				`Sec-WebSocket-Key: ${key}`,
				"Sec-WebSocket-Version: 13"
			];
			if (upstreamCookie !== void 0) requestLines.push(`Cookie: ${upstreamCookie}`);
			const protocol = headerValue(request.headers, "sec-websocket-protocol");
			const extensions = headerValue(request.headers, "sec-websocket-extensions");
			if (protocol !== void 0) requestLines.push(`Sec-WebSocket-Protocol: ${protocol}`);
			if (extensions !== void 0) requestLines.push(`Sec-WebSocket-Extensions: ${extensions}`);
			requestLines.push("", "");
			upstream.write(requestLines.join("\r\n"));
			if (head.length > 0) upstream.write(head);
			const handshake = await this.readUpgradeResponse(upstream, websocketAccept(key));
			upstream.setTimeout(0);
			client.write(handshake.header);
			if (handshake.remainder.length > 0) client.write(handshake.remainder);
			upstream.pipe(client);
			client.pipe(upstream);
			client.resume();
		} catch (error) {
			closeBoth();
			if (error instanceof HttpError) throw error;
			throw new HttpError(502, "upstream_unavailable");
		}
	}
	/** Loopback-only DSH WebServer route for opening pairing and managing devices. */
	localAdminRoute(prefix = LOCAL_ADMIN_PREFIX, authenticateDesktop) {
		return {
			kind: "prefix",
			path: prefix,
			handler: async (request, response) => {
				try {
					const target = parseRequestTarget(request.url);
					assertLocalAdminTrust(request, request.method === "POST", () => authenticateDesktop?.(request) === true);
					if (target.search !== "") throw new HttpError(400, "bad_request");
					if (request.method === "GET" && target.decodedPathname === `${prefix}/status`) {
						sendJson(response, 200, {
							gateway: this.address(),
							pairing: this.access.pairingStatus(),
							deviceCount: this.access.listDevices().length,
							resources: {
								connections: this.connectedSockets.size,
								activeRequests: this.activeRequests.size,
								webSockets: this.activeWebSockets.size
							},
							discovery: this.discoveryStatus()
						}, false);
						return;
					}
					if (request.method === "GET" && target.decodedPathname === `${prefix}/devices`) {
						sendJson(response, 200, { devices: this.access.listDevices() }, false);
						return;
					}
					if (request.method === "POST" && target.decodedPathname === `${prefix}/pairing/open`) {
						const body = await readJsonObject(request, MAX_CONTROL_BODY_BYTES);
						if (body.ttlMs !== void 0 && typeof body.ttlMs !== "number") throw new HttpError(400, "bad_request");
						const opened = await this.access.openPairing(body.ttlMs);
						const requiresRemoteCa = this.config.pairingCaFile !== void 0 && !this.config.discovery;
						const appKey = `yuyuan${requiresRemoteCa ? "2" : "1"}.${this.config.instanceId}.${opened.token}`;
						const fragment = requiresRemoteCa ? `token=${opened.token}&key=${appKey}` : `instance=${this.config.instanceId}&token=${opened.token}`;
						const pairUrl = `${this.address().origin}/mobile-access/pair#${fragment}`;
						const appPairUrl = pairUrl;
						let qrSvg = "";
						let qrStyles;
						try {
							qrStyles = styledQrVariants(appPairUrl);
							qrSvg = qrStyles.plain ?? "";
						} catch {}
						sendJson(response, 201, {
							...opened,
							appKey,
							pairUrl,
							appPairUrl,
							qrSvg,
							...qrStyles === void 0 ? {} : { qrStyles }
						}, false);
						return;
					}
					if (request.method === "POST" && target.decodedPathname === `${prefix}/devices/revoke`) {
						const body = await readJsonObject(request, MAX_CONTROL_BODY_BYTES);
						if (typeof body.deviceId !== "string" || !/^[a-f\d]{32}$/u.test(body.deviceId)) throw new HttpError(400, "bad_request");
						if (!await this.access.revokeDevice(body.deviceId)) throw new HttpError(404, "not_found");
						await this.clientModulePreferences.removeDevice(body.deviceId).catch(() => {
							process.emitWarning("Unable to remove revoked device client preferences", { code: "DSH_MOBILE_PREFERENCE_CLEANUP_FAILED" });
						});
						sendJson(response, 200, { revoked: true }, false);
						return;
					}
					if (request.method === "POST" && target.decodedPathname === `${prefix}/devices/reset`) {
						if ((await readJsonObject(request, MAX_CONTROL_BODY_BYTES)).confirm !== true) throw new HttpError(400, "bad_request");
						const removed = this.access.listDevices().map((device) => device.id);
						await this.access.resetDevices();
						await this.clientModulePreferences.removeDevices(removed).catch(() => {
							process.emitWarning("Unable to remove revoked device client preferences", { code: "DSH_MOBILE_PREFERENCE_CLEANUP_FAILED" });
						});
						sendJson(response, 200, { reset: true }, false);
						return;
					}
					throw new HttpError(404, "not_found");
				} catch (error) {
					const mapped = mapError(error);
					if (response.headersSent) response.destroy();
					else sendFailure(response, mapped.status, mapped.code, false);
				}
			}
		};
	}
	/** Close listeners and abort all accepted work before resolving teardown. */
	async close() {
		if (this.closeTask !== void 0) return this.closeTask;
		this.closeTask = this.performClose();
		return this.closeTask;
	}
	async performClose() {
		this.closing = true;
		for (const controller of this.clientModuleOperations) controller.abort();
		if (this.extensionChangeTimer !== void 0) clearInterval(this.extensionChangeTimer);
		this.extensionChangeTimer = void 0;
		this.removeExtensionContentListener();
		this.upstreamAuthRequest?.destroy();
		this.upstreamAuthRequest = void 0;
		this.removeSessionListener();
		this.pendingDeviceRevocations.clear();
		const accessClose = this.ownsAccess ? this.access.close() : Promise.resolve();
		for (const stored of this.mobileBootBatches.values()) stored.assembly?.controller.abort();
		for (const request of this.activeRequests.values()) request.abort();
		for (const websocket of this.activeWebSockets.values()) {
			websocket.client.destroy();
			websocket.upstream.destroy();
		}
		for (const socket of this.connectedSockets) socket.destroy();
		if (this.discoveryTimer !== void 0) clearInterval(this.discoveryTimer);
		this.discoveryTimer = void 0;
		await this.closeBonjour();
		const discoverySocket = this.discoverySocket;
		this.discoverySocket = void 0;
		if (discoverySocket !== void 0) await new Promise((resolve) => {
			discoverySocket.close(() => resolve());
		});
		const server = this.server;
		this.server = void 0;
		if (server !== void 0 && server.listening) {
			server.closeAllConnections();
			await new Promise((resolve) => {
				server.close(() => resolve());
			});
		}
		await accessClose;
		await Promise.allSettled(this.clientModuleTasks);
		await Promise.allSettled(this.clientModuleRevocations);
		this.activeRequests.clear();
		this.activeWebSockets.clear();
		this.connectedSockets.clear();
		this.policy = void 0;
		this.listenerPort = void 0;
	}
	/** Safe metadata helper for direct loopback integrations. */
	devices() {
		return this.access.listDevices();
	}
	/** Status shown by the loopback mobile-access control card. */
	extensionStatus() {
		return this.extensions?.status() ?? {
			loaded: 0,
			failed: 0
		};
	}
};
//#endregion
//#region src/storage.ts
function assertInteger(value, name) {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error(`device state ${name} must be a non-negative integer`);
}
function parseDevice(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("device state contains an invalid device");
	const record = value;
	if (typeof record.id !== "string" || !/^[a-f\d]{32}$/u.test(record.id)) throw new Error("device state contains an invalid id");
	if (typeof record.label !== "string" || record.label.length < 1 || record.label.length > 64 || /[\u0000-\u001f\u007f]/u.test(record.label)) throw new Error("device state contains an invalid label");
	if (typeof record.tokenDigest !== "string" || !/^[a-f\d]{64}$/u.test(record.tokenDigest)) throw new Error("device state contains an invalid credential digest");
	if (record.nativeInstanceId !== void 0 && (typeof record.nativeInstanceId !== "string" || !/^[a-f\d]{64}$/u.test(record.nativeInstanceId))) throw new Error("device state contains an invalid native instance id");
	if (record.clientInstance !== void 0 && (typeof record.clientInstance !== "string" || !/^[a-f\d]{32}$/u.test(record.clientInstance))) throw new Error("device state contains an invalid client instance id");
	for (const [field, limit] of [["model", 64], ["platform", 16]]) {
		const candidate = record[field];
		if (candidate !== void 0 && (typeof candidate !== "string" || candidate.length < 1 || candidate.length > limit || /[\u0000-\u001f\u007f]/u.test(candidate))) throw new Error(`device state contains an invalid ${field}`);
	}
	assertInteger(record.createdAt, "createdAt");
	assertInteger(record.expiresAt, "expiresAt");
	assertInteger(record.lastSeenAt, "lastSeenAt");
	if (record.revokedAt !== void 0) assertInteger(record.revokedAt, "revokedAt");
	if (record.expiresAt <= record.createdAt || record.lastSeenAt < record.createdAt) throw new Error("device state contains inconsistent timestamps");
	return Object.freeze({
		id: record.id,
		label: record.label,
		tokenDigest: record.tokenDigest,
		createdAt: record.createdAt,
		expiresAt: record.expiresAt,
		lastSeenAt: record.lastSeenAt,
		...record.model === void 0 ? {} : { model: record.model },
		...record.platform === void 0 ? {} : { platform: record.platform },
		...record.nativeInstanceId === void 0 ? {} : { nativeInstanceId: record.nativeInstanceId },
		...record.clientInstance === void 0 ? {} : { clientInstance: record.clientInstance },
		...record.revokedAt === void 0 ? {} : { revokedAt: record.revokedAt }
	});
}
/** Validate durable data before it can authorize a device. */
function parseDeviceSnapshot(value, maximumDevices = 256) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("device state must be an object");
	const snapshot = value;
	if (snapshot.version !== 1 && snapshot.version !== 2 || !Array.isArray(snapshot.devices) || snapshot.devices.length > maximumDevices) throw new Error("device state has an unsupported version or device count");
	const devices = snapshot.devices.map(parseDevice);
	if (new Set(devices.map((device) => device.id)).size !== devices.length || new Set(devices.map((device) => device.tokenDigest)).size !== devices.length) throw new Error("device state contains duplicate device identities");
	return Object.freeze({
		version: snapshot.version,
		devices: Object.freeze(devices)
	});
}
function snapshotForSave(snapshot, maximumDevices) {
	const validated = parseDeviceSnapshot(snapshot, maximumDevices);
	return Object.freeze({
		version: 2,
		devices: validated.devices
	});
}
/** Atomic JSON implementation with symlink refusal and owner-only file creation. */
var JsonDeviceStore = class {
	file;
	maximumDevices;
	constructor(file, maximumDevices = 256) {
		this.file = file;
		this.maximumDevices = maximumDevices;
	}
	async load() {
		const primary = await this.readSnapshot(this.file).catch(() => void 0);
		if (primary !== void 0) return primary;
		const backup = await this.readSnapshot(`${this.file}.bak`).catch(() => void 0);
		if (backup === void 0) {
			if (await lstat(this.file).then(() => false, (error) => error.code === "ENOENT")) return Object.freeze({
				version: 1,
				devices: Object.freeze([])
			});
			throw new Error("device state is unreadable and no usable backup exists");
		}
		await this.writeSnapshot(backup);
		return backup;
	}
	async readSnapshot(file) {
		const stat = await lstat(file);
		if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1048576) throw new Error("device state must be a regular file no larger than 1 MiB");
		await restrictPrivateFile(file);
		let parsed;
		try {
			parsed = JSON.parse(await readFile(file, "utf8"));
		} catch (error) {
			throw new Error("device state is not valid JSON", { cause: error });
		}
		return parseDeviceSnapshot(parsed, this.maximumDevices);
	}
	async save(snapshot) {
		const validated = snapshotForSave(snapshot, this.maximumDevices);
		await this.writeSnapshot(validated);
	}
	async writeSnapshot(snapshot) {
		const validated = snapshotForSave(snapshot, this.maximumDevices);
		const directory = dirname(this.file);
		await mkdir(directory, {
			recursive: true,
			mode: 448
		});
		try {
			const current = await lstat(this.file);
			if (!current.isFile() || current.isSymbolicLink()) throw new Error("device state target must remain a regular file");
		} catch (error) {
			if (error.code !== "ENOENT") throw error;
		}
		const temporary = join(directory, `.${basename(this.file)}.${randomBytes(12).toString("hex")}.tmp`);
		try {
			const encoded = `${JSON.stringify(validated)}\n`;
			await writeFile(temporary, encoded, {
				encoding: "utf8",
				flag: "wx",
				mode: 384
			});
			await rename(temporary, this.file);
			await restrictPrivateFile(this.file);
			try {
				await writeFile(`${this.file}.bak`, encoded, {
					encoding: "utf8",
					flag: "w",
					mode: 384
				});
				await restrictPrivateFile(`${this.file}.bak`);
			} catch {}
		} catch (error) {
			try {
				await rm(temporary, { force: true });
			} catch (cleanupError) {
				throw new AggregateError([error, cleanupError], "device state write and temporary cleanup both failed");
			}
			throw error;
		}
	}
};
/**
* Union of the LAN and remote pairing stores.
*
* Paired phones used to be written to either `devices.json` (LAN) or
* `remote/devices.json` (FRP/tunnel), so a phone paired on Wi-Fi was rejected
* by remote gateways and vice-versa. The Host P2P gateway must accept every
* pairing the desktop has ever issued; it loads the union and mirrors saves
* back to both files so LAN, FRP and P2P all see the same device set.
*/
var UnionDeviceStore = class {
	stores;
	maximumDevices;
	constructor(stores, maximumDevices = 256) {
		this.stores = stores;
		this.maximumDevices = maximumDevices;
	}
	async load() {
		const snapshots = await Promise.all(this.stores.map((store) => store.load().catch(() => void 0)));
		const byId = /* @__PURE__ */ new Map();
		const digests = /* @__PURE__ */ new Set();
		for (const snapshot of snapshots) {
			if (snapshot === void 0) continue;
			for (const device of snapshot.devices) {
				if (device.revokedAt !== void 0) continue;
				const existing = byId.get(device.id);
				if (existing !== void 0) {
					if (device.lastSeenAt > existing.lastSeenAt) {
						digests.delete(existing.tokenDigest);
						byId.set(device.id, device);
						digests.add(device.tokenDigest);
					}
					continue;
				}
				if (digests.has(device.tokenDigest)) continue;
				if (byId.size >= this.maximumDevices) continue;
				byId.set(device.id, device);
				digests.add(device.tokenDigest);
			}
		}
		return Object.freeze({
			version: 2,
			devices: Object.freeze([...byId.values()])
		});
	}
	async save(snapshot) {
		const validated = parseDeviceSnapshot(snapshot, this.maximumDevices);
		const rejected = (await Promise.allSettled(this.stores.map((store) => store.save(validated)))).find((result) => result.status === "rejected");
		if (rejected !== void 0) throw rejected.reason;
	}
};
/** In-memory store useful for embedding and deterministic tests. */
var MemoryDeviceStore = class {
	snapshot;
	constructor(initial = {
		version: 1,
		devices: []
	}) {
		this.snapshot = parseDeviceSnapshot(initial);
	}
	async load() {
		return structuredClone(this.snapshot);
	}
	async save(snapshot) {
		this.snapshot = structuredClone(snapshotForSave(snapshot));
	}
	/** Return a defensive copy for assertions or administrative export. */
	inspect() {
		return structuredClone(this.snapshot);
	}
};
//#endregion
//#region src/managed-files.ts
/** Refuse link-shaped ancestors inside an owned state root before accessing a child. */
async function assertManagedParents(root, target, prefix) {
	const parent = resolve(root);
	const candidate = resolve(target);
	const offset = relative(parent, candidate);
	if (!isAbsolute(root) || offset !== "" && (offset.startsWith("..") || isAbsolute(offset))) throw new Error(`${prefix}_path_invalid`);
	const paths = [parent];
	let cursor = parent;
	if (offset !== "") for (const segment of relative(parent, dirname(candidate)).split(/[\\/]/u).filter(Boolean)) {
		cursor = join(cursor, segment);
		paths.push(cursor);
	}
	for (const path of paths) {
		let entry;
		try {
			entry = await lstat(path);
		} catch (error) {
			if (error.code === "ENOENT") continue;
			throw error;
		}
		if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error(`${prefix}_path_invalid`);
	}
}
/** Retry Windows handle contention while checking ownership before every mutation. */
async function mutateManagedPath(validate, mutate) {
	let original;
	for (let attempt = 0;; attempt++) {
		await validate();
		try {
			await mutate();
			return;
		} catch (error) {
			const code = error.code;
			if (process.platform !== "win32" || code !== "EPERM" && code !== "EBUSY") throw error;
			if (attempt === 0) original = error;
			if (attempt === 7) throw original;
			await new Promise((resolve) => setTimeout(resolve, Math.min(50 * 2 ** attempt, 400)));
		}
	}
}
/** Move only owned paths, retaining parent checks on every Windows retry. */
async function renameManagedPath(root, source, destination, prefix) {
	if (resolve(source) === resolve(root) || resolve(destination) === resolve(root)) throw new Error(`${prefix}_path_invalid`);
	await mutateManagedPath(async () => {
		await assertManagedParents(root, source, prefix);
		await assertManagedParents(root, destination, prefix);
	}, () => rename(source, destination));
}
/** Create a real owned directory; secure new directories without changing existing child ACLs. */
async function ensureManagedDirectory(root, directory, prefix) {
	await assertManagedParents(root, directory, prefix);
	const created = await mkdir(directory, {
		recursive: true,
		mode: 448
	});
	const entry = await lstat(directory);
	if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error(`${prefix}_path_invalid`);
	if (created !== void 0) await restrictPrivateFile(directory, 448);
}
/** Delete an owned child tree; remove links themselves and never delete the root. */
async function removeManagedTree(root, target, prefix) {
	if (resolve(target) === resolve(root)) throw new Error(`${prefix}_path_invalid`);
	await assertManagedParents(root, target, prefix);
	let entry;
	try {
		entry = await lstat(target);
	} catch (error) {
		if (error.code === "ENOENT") return;
		throw error;
	}
	if (entry.isSymbolicLink() || !entry.isDirectory()) {
		await mutateManagedPath(() => assertManagedParents(root, target, prefix), () => unlink(target));
		return;
	}
	for (const name of await readdir(target)) await removeManagedTree(root, join(target, name), prefix);
	await mutateManagedPath(() => assertManagedParents(root, target, prefix), () => rmdir(target));
}
/** Validate every selected child, then await all deletion work even when one fails. */
async function removeManagedPaths(root, paths, prefix) {
	for (const path of paths) {
		if (resolve(path) === resolve(root)) throw new Error(`${prefix}_path_invalid`);
		await assertManagedParents(root, path, prefix);
	}
	const errors = (await Promise.allSettled(paths.map((path) => removeManagedTree(root, path, prefix)))).filter((result) => result.status === "rejected").map((result) => result.reason);
	if (errors.length === 1) throw errors[0];
	if (errors.length > 1) throw new AggregateError(errors, `${prefix}_cleanup_failed`);
}
/** Atomically replace one sensitive file beneath real owned directories. */
async function writeManagedPrivateFile(root, file, body, prefix) {
	await ensureManagedDirectory(root, dirname(file), prefix);
	try {
		const entry = await lstat(file);
		if (!entry.isFile() || entry.isSymbolicLink()) throw new Error(`${prefix}_config_target_invalid`);
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
	const temporary = join(dirname(file), "." + basename(file) + "." + randomBytes(12).toString("hex") + ".tmp");
	let failed = false;
	try {
		await writeFile(temporary, body, {
			encoding: "utf8",
			flag: "wx",
			mode: 384
		});
		await restrictPrivateFile(temporary);
		await renameManagedPath(root, temporary, file, prefix);
	} catch (error) {
		failed = true;
		throw error;
	} finally {
		try {
			await removeManagedTree(root, temporary, prefix);
		} catch (error) {
			if (!failed) throw error;
		}
	}
}
/** Promote a verified directory, restoring the previous version if promotion fails. */
async function replaceManagedDirectory(root, target, candidate, prefix, operations = {}) {
	if (resolve(target) === resolve(root) || resolve(candidate) === resolve(root)) throw new Error(`${prefix}_path_invalid`);
	const move = async (source, destination) => {
		await assertManagedParents(root, source, prefix);
		await assertManagedParents(root, destination, prefix);
		if (operations.move === void 0) await renameManagedPath(root, source, destination, prefix);
		else await operations.move(source, destination);
	};
	const remove = operations.remove ?? ((path) => removeManagedTree(root, path, prefix));
	const backup = join(dirname(target), `.${basename(target)}.previous-${randomBytes(12).toString("hex")}`);
	let previous = false;
	let promoted = false;
	try {
		await assertManagedParents(root, join(candidate, "publication-check"), prefix);
		await assertManagedParents(root, target, prefix);
		try {
			const entry = await lstat(target);
			if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error(`${prefix}_path_invalid`);
			await move(target, backup);
			previous = true;
		} catch (error) {
			if (error.code !== "ENOENT") throw error;
		}
		try {
			await move(candidate, target);
			promoted = true;
		} catch (error) {
			if (previous) try {
				await move(backup, target);
				previous = false;
			} catch (restoreError) {
				throw new AggregateError([error, restoreError], `${prefix}_component_replace_failed`);
			}
			throw error;
		}
	} finally {
		try {
			await remove(candidate);
		} catch (_error) {
			process.emitWarning(`${prefix} candidate cleanup failed`, { code: "DSH_MOBILE_COMPONENT_CLEANUP_FAILED" });
		}
		if (promoted && previous) try {
			await remove(backup);
		} catch (_error) {
			process.emitWarning(`${prefix} previous component cleanup failed`, { code: "DSH_MOBILE_COMPONENT_CLEANUP_FAILED" });
		}
	}
}
//#endregion
//#region src/component-download.ts
/**
* Hosts a pinned GitHub release download may redirect to.
*
* `github.com/<owner>/<repo>/releases/download/<tag>/<asset>` does not serve the bytes itself: it
* answers 302 with a signed URL on a release-asset host. A fetch configured with
* `redirect: 'error'` fails that hop as `TypeError: fetch failed` (cause: `unexpected redirect`)
* before a single byte is transferred, which is exactly how the cloudflared component could never
* install. Following one validated hop keeps the origin restriction while allowing the shape
* every GitHub release download uses.
*/
const RELEASE_ASSET_HOSTS = Object.freeze(["release-assets.githubusercontent.com", "objects.githubusercontent.com"]);
/** Release an unused body without replacing a download or validation failure. */
async function discardBody(body) {
	if (body === null) return;
	try {
		await body.cancel();
	} catch (_error) {}
}
/** Follow one redirect hop after checking its scheme and host. A second hop is refused. */
async function followValidatedRedirect(response, request) {
	let target;
	try {
		const location = response.headers.get("location");
		if (location === null) throw new Error(`${request.errorPrefix}_download_redirect_missing`);
		try {
			target = new URL(location, request.url);
		} catch {
			throw new Error(`${request.errorPrefix}_download_redirect_invalid`);
		}
		const hosts = request.redirectHosts ?? RELEASE_ASSET_HOSTS;
		if (target.protocol !== "https:" || !hosts.includes(target.hostname)) throw new Error(`${request.errorPrefix}_download_redirect_rejected`);
	} finally {
		await discardBody(response.body);
	}
	return fetch(target, {
		redirect: "error",
		signal: request.signal
	});
}
/** Attempts per install. A 55 MB transfer through a TUN proxy can reset mid-stream: the first
* real run in the development environment failed after 1.5 MB and succeeded on the next attempt,
* which is exactly the confusing "nothing happened" the user saw. */
const DOWNLOAD_ATTEMPTS = 2;
const RETRY_DELAY_MS = 750;
/** Whether a failure is a transport problem worth a second attempt rather than a verdict. */
function isRetryable(error) {
	if (error instanceof TypeError) return true;
	if (error instanceof Error && /_download_http_5\d\d$/u.test(error.message)) return true;
	return false;
}
function delay(ms) {
	return new Promise((resolve) => {
		setTimeout(resolve, ms);
	});
}
async function attemptDownload(request) {
	const first = await fetch(request.url, {
		redirect: "manual",
		signal: request.signal
	});
	const response = first.status >= 300 && first.status < 400 ? await followValidatedRedirect(first, request) : first;
	let reader;
	let ended = false;
	try {
		if (!response.ok) throw new Error(`${request.errorPrefix}_download_http_${String(response.status)}`);
		const contentLength = response.headers.get("content-length");
		if (contentLength !== null && (!/^\d+$/u.test(contentLength) || Number(contentLength) !== request.expectedBytes)) throw new Error(`${request.errorPrefix}_download_size_mismatch`);
		if (response.body === null) throw new Error(`${request.errorPrefix}_download_size_mismatch`);
		const bytes = new Uint8Array(request.expectedBytes);
		reader = response.body.getReader();
		let received = 0;
		while (true) {
			const chunk = await reader.read();
			if (chunk.done) {
				ended = true;
				break;
			}
			if (chunk.value.byteLength > bytes.byteLength - received) throw new Error(`${request.errorPrefix}_download_size_mismatch`);
			bytes.set(chunk.value, received);
			received += chunk.value.byteLength;
		}
		if (received !== request.expectedBytes) throw new Error(`${request.errorPrefix}_download_size_mismatch`);
		return bytes;
	} finally {
		if (reader === void 0) await discardBody(response.body);
		else try {
			if (!ended) await discardBody(reader);
		} finally {
			reader.releaseLock();
		}
	}
}
/**
* Download a pinned artifact, following at most one validated redirect, and check its exact length.
* A transport failure is retried once; a length or redirect verdict is not. The caller still
* verifies the SHA-256 before publishing anything.
* @param request - the pinned URL, its exact byte length and the caller's error prefix.
* @returns the artifact bytes.
*/
async function downloadPinnedArtifact(request) {
	let lastError;
	for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt += 1) try {
		return await attemptDownload(request);
	} catch (error) {
		lastError = error;
		if (attempt === DOWNLOAD_ATTEMPTS || !isRetryable(error)) throw error;
		await delay(RETRY_DELAY_MS);
	}
	throw lastError;
}
//#endregion
//#region src/frp-component.ts
const FRP_VERSION$1 = "0.70.1";
const MAX_ARCHIVE_ENTRIES$1 = 128;
const MAX_ARCHIVE_LIST_BYTES$1 = 262144;
/** Pinned official FRP release metadata for supported desktop targets. */
const FRP_COMPONENT_RELEASES = Object.freeze(Object.fromEntries([
	{
		platform: "win32",
		arch: "x64",
		archiveName: "frp.zip",
		executableName: "frpc.exe",
		downloadBytes: 13924309,
		downloadSha256: "531f3cd3cc41c0b4f077b54fe6b7dd83c0ff727e7f0bf412a4c78fa279165de5",
		downloadUrl: `https://github.com/fatedier/frp/releases/download/v${FRP_VERSION$1}/frp_${FRP_VERSION$1}_windows_amd64.zip`
	},
	{
		platform: "win32",
		arch: "arm64",
		archiveName: "frp.zip",
		executableName: "frpc.exe",
		downloadBytes: 12204751,
		downloadSha256: "74d3acaf0f03ee190dd0462f9b49861dca50b0559c5488af4b36572fc951fcca",
		downloadUrl: `https://github.com/fatedier/frp/releases/download/v${FRP_VERSION$1}/frp_${FRP_VERSION$1}_windows_arm64.zip`
	},
	{
		platform: "linux",
		arch: "x64",
		archiveName: "frp.tar.gz",
		executableName: "frpc",
		downloadBytes: 13924042,
		downloadSha256: "333da23d1b9009d7c01638e9ba38cf4600f7d37d393f854e96ee1396adefa9a6",
		downloadUrl: `https://github.com/fatedier/frp/releases/download/v${FRP_VERSION$1}/frp_${FRP_VERSION$1}_linux_amd64.tar.gz`
	},
	{
		platform: "linux",
		arch: "arm64",
		archiveName: "frp.tar.gz",
		executableName: "frpc",
		downloadBytes: 12371290,
		downloadSha256: "3990f396a9a490ee7f0e5f355287750ed41520064ed999eab443b5e9a78d773d",
		downloadUrl: `https://github.com/fatedier/frp/releases/download/v${FRP_VERSION$1}/frp_${FRP_VERSION$1}_linux_arm64.tar.gz`
	},
	{
		platform: "darwin",
		arch: "x64",
		archiveName: "frp.tar.gz",
		executableName: "frpc",
		downloadBytes: 13951979,
		downloadSha256: "cbf69cf26e5553e914e97d37f5d4367fa30f5f531d073a889465af4719281e25",
		downloadUrl: `https://github.com/fatedier/frp/releases/download/v${FRP_VERSION$1}/frp_${FRP_VERSION$1}_darwin_amd64.tar.gz`
	},
	{
		platform: "darwin",
		arch: "arm64",
		archiveName: "frp.tar.gz",
		executableName: "frpc",
		downloadBytes: 12670664,
		downloadSha256: "cfa733b5a261c1647edee3c1fc4133d2542989b28f5602e81d47fc821d25c55f",
		downloadUrl: `https://github.com/fatedier/frp/releases/download/v${FRP_VERSION$1}/frp_${FRP_VERSION$1}_darwin_arm64.tar.gz`
	}
].map((release) => [`${release.platform}-${release.arch}`, Object.freeze(release)])));
function inside$3(parent, child) {
	const candidate = relative(parent, child);
	return candidate !== "" && !candidate.startsWith("..") && !isAbsolute(candidate);
}
async function regularFile$2(file) {
	try {
		const entry = await lstat(file);
		return entry.isFile() && !entry.isSymbolicLink();
	} catch (error) {
		if (error.code === "ENOENT") return false;
		throw error;
	}
}
function sha256$2(bytes) {
	return createHash("sha256").update(bytes).digest("hex");
}
async function runCapture$1(file, args) {
	return new Promise((resolveRun, reject) => {
		execFile(file, [...args], {
			windowsHide: true,
			timeout: 12e4,
			maxBuffer: MAX_ARCHIVE_LIST_BYTES$1,
			encoding: "utf8"
		}, (error, stdout) => {
			if (error === null) resolveRun(stdout);
			else reject(error);
		});
	});
}
function validatedArchiveEntry$1(rawEntry) {
	if (rawEntry.length === 0 || rawEntry.includes("\\") || rawEntry.includes("\0") || rawEntry.startsWith("/") || /^[a-zA-Z]:/u.test(rawEntry)) throw new Error("frp_archive_path_invalid");
	const segments = rawEntry.replace(/\/$/u, "").split("/");
	if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) throw new Error("frp_archive_path_invalid");
	return segments;
}
/** Select exactly one nested frpc executable from a safe archive listing. */
function selectFrpExecutableEntry(entries, executableName) {
	if (entries.length === 0 || entries.length > MAX_ARCHIVE_ENTRIES$1) throw new Error("frp_archive_entries_invalid");
	let executableEntry;
	for (const entry of entries) {
		const segments = validatedArchiveEntry$1(entry);
		if (segments.length >= 2 && segments.at(-1) === executableName) {
			if (executableEntry !== void 0) throw new Error("frp_archive_executable_ambiguous");
			executableEntry = entry.replace(/\/$/u, "");
		}
	}
	if (executableEntry === void 0) throw new Error("frp_archive_executable_missing");
	return executableEntry;
}
async function defaultExtractArtifact$2(archive, destination, executableName) {
	const tar = process.platform === "win32" ? "tar.exe" : "tar";
	const executableEntry = selectFrpExecutableEntry((await runCapture$1(tar, ["-tf", archive])).split(/\r?\n/u).filter((entry) => entry.length > 0), executableName);
	const unpacked = join(destination, "archive");
	await mkdir(unpacked, {
		recursive: true,
		mode: 448
	});
	await runCapture$1(tar, [
		"-xf",
		archive,
		"-C",
		unpacked,
		executableEntry
	]);
	const extracted = join(unpacked, ...validatedArchiveEntry$1(executableEntry));
	if (!await regularFile$2(extracted)) throw new Error("frp_archive_executable_invalid");
	await copyFile(extracted, join(destination, executableName));
}
async function defaultFetchArtifact$2(artifact, signal) {
	return downloadPinnedArtifact({
		url: artifact.downloadUrl,
		expectedBytes: artifact.downloadBytes,
		errorPrefix: "frp",
		signal
	});
}
async function defaultInspectExecutable(executable) {
	return (await runCapture$1(executable, ["--version"])).trim();
}
/** Owns the optional official frpc binary inside the DSH Mobile state directory. */
var FrpComponentManager = class {
	executable;
	componentRoot;
	componentStorage;
	logRoot;
	stagingRoot;
	stateDirectory;
	artifact;
	fetchArtifact;
	extractArtifact;
	inspectExecutable;
	installed = false;
	installedBytes = 0;
	errorCode;
	queue = Promise.resolve();
	constructor(options) {
		if (!isAbsolute(options.stateDirectory)) throw new Error("frp state directory must be absolute");
		const stateDirectory = resolve(options.stateDirectory);
		this.stateDirectory = stateDirectory;
		const platform = options.platform ?? process.platform;
		const arch = options.arch ?? process.arch;
		this.artifact = FRP_COMPONENT_RELEASES[`${platform}-${arch}`];
		this.componentRoot = join(stateDirectory, "components", "frp");
		this.componentStorage = join(this.componentRoot, FRP_VERSION$1);
		this.executable = join(this.componentStorage, platform === "win32" ? "frpc.exe" : "frpc");
		this.logRoot = join(stateDirectory, "logs", "frp");
		this.stagingRoot = join(stateDirectory, "staging", "frp");
		for (const child of [
			this.componentRoot,
			this.componentStorage,
			this.logRoot,
			this.stagingRoot
		]) if (!inside$3(stateDirectory, child)) throw new Error("frp component path escaped its state directory");
		this.fetchArtifact = options.fetchArtifact ?? defaultFetchArtifact$2;
		this.extractArtifact = options.extractArtifact ?? defaultExtractArtifact$2;
		this.inspectExecutable = options.inspectExecutable ?? defaultInspectExecutable;
	}
	/** Inspect the managed executable without relying on global FRP installations. */
	async initialize() {
		this.installed = false;
		this.installedBytes = 0;
		this.errorCode = void 0;
		try {
			await assertManagedParents(this.stateDirectory, this.executable, "frp");
			this.installed = await regularFile$2(this.executable);
			this.installedBytes = this.installed ? (await stat(this.executable)).size : 0;
			if (this.installed) {
				if (await this.inspectExecutable(this.executable) !== FRP_VERSION$1) throw new Error("frp_component_version_mismatch");
			}
		} catch (_error) {
			this.installed = false;
			this.installedBytes = 0;
			this.errorCode = "frp_component_invalid";
		}
	}
	/** Return component metadata without exposing configuration or credentials. */
	status() {
		return Object.freeze({
			supported: this.artifact !== void 0,
			installed: this.installed,
			version: FRP_VERSION$1,
			downloadBytes: this.artifact?.downloadBytes ?? 0,
			installedBytes: this.installedBytes,
			sourceUrl: this.artifact?.downloadUrl ?? "https://github.com/fatedier/frp/releases",
			releasePage: `https://github.com/fatedier/frp/releases/tag/v${FRP_VERSION$1}`,
			storagePath: this.componentRoot,
			...this.errorCode === void 0 ? {} : { errorCode: this.errorCode }
		});
	}
	/** Download, verify, and extract only frpc after explicit confirmation. */
	install() {
		return this.enqueue(async () => {
			const artifact = this.artifact;
			if (artifact === void 0) throw new Error("frp_component_unsupported");
			await assertManagedParents(this.stateDirectory, this.executable, "frp");
			await ensureManagedDirectory(this.stateDirectory, this.stagingRoot, "frp");
			const staging = await mkdtemp(join(this.stagingRoot, "install-"));
			try {
				const controller = new AbortController();
				const timeout = setTimeout(() => {
					controller.abort();
				}, 12e4);
				timeout.unref();
				let bytes;
				try {
					bytes = await this.fetchArtifact(artifact, controller.signal);
				} finally {
					clearTimeout(timeout);
				}
				if (bytes.byteLength !== artifact.downloadBytes) throw new Error("frp_download_size_mismatch");
				if (sha256$2(bytes) !== artifact.downloadSha256) throw new Error("frp_download_hash_mismatch");
				const archive = join(staging, artifact.archiveName);
				await writeFile(archive, bytes, {
					flag: "wx",
					mode: 384
				});
				await this.extractArtifact(archive, staging, artifact.executableName);
				const extracted = join(staging, artifact.executableName);
				if (!await regularFile$2(extracted)) throw new Error("frp_executable_missing");
				await chmod(extracted, 448);
				if (await this.inspectExecutable(extracted) !== FRP_VERSION$1) throw new Error("frp_component_version_mismatch");
				const candidate = join(this.componentRoot, `.install-${randomBytes(12).toString("hex")}`);
				await ensureManagedDirectory(this.stateDirectory, candidate, "frp");
				try {
					const candidateExecutable = join(candidate, artifact.executableName);
					await copyFile(extracted, candidateExecutable);
					await chmod(candidateExecutable, 448);
					await replaceManagedDirectory(this.stateDirectory, this.componentStorage, candidate, "frp");
				} catch (error) {
					try {
						await removeManagedTree(this.stateDirectory, candidate, "frp");
					} catch (_cleanupError) {
						process.emitWarning("FRP candidate cleanup failed", { code: "DSH_MOBILE_COMPONENT_CLEANUP_FAILED" });
					}
					throw error;
				}
				this.installed = true;
				this.installedBytes = (await stat(this.executable)).size;
				this.errorCode = void 0;
			} finally {
				await removeManagedTree(this.stateDirectory, staging, "frp");
			}
		});
	}
	/** Remove all FRP executable, staging, and log files owned by DSH Mobile. */
	purge() {
		return this.enqueue(async () => {
			await removeManagedPaths(this.stateDirectory, [
				this.componentRoot,
				this.logRoot,
				this.stagingRoot
			], "frp");
			this.installed = false;
			this.installedBytes = 0;
			this.errorCode = void 0;
		});
	}
	enqueue(operation) {
		const task = this.queue.then(operation, operation);
		this.queue = task.then(() => void 0, () => void 0);
		return task.then(() => this.status());
	}
};
//#endregion
//#region src/windows-msi-extract.ts
/** A failed read-only MSI extraction; causes deliberately exclude raw command arguments. */
var WindowsMsiExtractionError = class extends Error {
	stage;
	elapsedMs;
	nativeCode;
	signal;
	killed;
	deadlineMs;
	constructor(stage, elapsedMs, nativeCode, details = {}) {
		const fields = Object.entries({
			...details,
			...nativeCode === void 0 ? {} : { code: nativeCode }
		}).map(([key, value]) => `${key}=${String(value)}`).join(", ");
		super(`cpolar_extract_${stage}_failed`, { cause: Object.assign(/* @__PURE__ */ new Error(`Windows cpolar ${stage} extraction failed after ${String(elapsedMs)} ms${fields === "" ? "" : ` (${fields})`}`), details) });
		this.stage = stage;
		this.elapsedMs = elapsedMs;
		this.nativeCode = nativeCode;
		this.name = "WindowsMsiExtractionError";
		this.signal = details.signal;
		this.killed = details.killed;
		this.deadlineMs = details.deadlineMs;
	}
};
const READ_MSI_CABINET = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
try {
  Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
[assembly: DefaultDllImportSearchPaths(DllImportSearchPath.System32)]

public sealed class DshMsiEntry {
  public string Member;
  public int Bytes;
  public long CabinetBytes;
}
public static class DshReadOnlyMsi {
  [DllImport("msi.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
  private static extern uint MsiOpenDatabaseW(string path, IntPtr mode, out uint database);
  [DllImport("msi.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
  private static extern uint MsiDatabaseOpenViewW(uint database, string query, out uint view);
  [DllImport("msi.dll", ExactSpelling = true)]
  private static extern uint MsiViewExecute(uint view, uint parameters);
  [DllImport("msi.dll", ExactSpelling = true)]
  private static extern uint MsiViewFetch(uint view, out uint record);
  [DllImport("msi.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
  private static extern uint MsiRecordGetStringW(uint record, uint field, StringBuilder value, ref uint size);
  [DllImport("msi.dll", ExactSpelling = true)]
  private static extern int MsiRecordGetInteger(uint record, uint field);
  [DllImport("msi.dll", ExactSpelling = true)]
  private static extern uint MsiRecordReadStream(uint record, uint field, byte[] buffer, ref uint size);
  [DllImport("msi.dll", ExactSpelling = true)]
  private static extern uint MsiRecordDataSize(uint record, uint field);
  [DllImport("msi.dll", ExactSpelling = true)]
  private static extern uint MsiCreateRecord(uint fields);
  [DllImport("msi.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
  private static extern uint MsiRecordSetStringW(uint record, uint field, string value);
  [DllImport("msi.dll", ExactSpelling = true)]
  private static extern uint MsiCloseHandle(uint handle);

  private static void Check(uint result) {
    if (result != 0) throw new InvalidOperationException("MSI_" + result);
  }
  private static string Text(uint record, uint field) {
    uint count = 512;
    var buffer = new StringBuilder((int)count + 1);
    Check(MsiRecordGetStringW(record, field, buffer, ref count));
    return buffer.ToString();
  }
  private static uint Query(uint database, string sql, uint parameters) {
    uint view = 0;
    Check(MsiDatabaseOpenViewW(database, sql, out view));
    try { Check(MsiViewExecute(view, parameters)); return view; }
    catch { MsiCloseHandle(view); throw; }
  }
  private static bool Next(uint view, out uint record) {
    uint result = MsiViewFetch(view, out record);
    if (result == 259) return false;
    Check(result);
    return record != 0;
  }
  public static DshMsiEntry Read(string msi, string output, string wanted, int expectedBytes) {
    uint database = 0;
    Check(MsiOpenDatabaseW(msi, IntPtr.Zero, out database));
    try {
      string member = null;
      int sequence = 0;
      uint view = Query(database, "SELECT File, FileName, FileSize, Sequence FROM File", 0);
      try {
        int rows = 0;
        uint record;
        while (Next(view, out record)) {
          try {
            if (++rows > 4096) throw new InvalidDataException("FILE_ROWS_LIMIT");
            string filename = Text(record, 2);
            string[] names = filename.Split('|');
            if (!String.Equals(names[names.Length - 1], wanted, StringComparison.OrdinalIgnoreCase)) continue;
            if (member != null) throw new InvalidDataException("FILE_AMBIGUOUS");
            member = Text(record, 1);
            sequence = MsiRecordGetInteger(record, 4);
            if (!Regex.IsMatch(member, @"\A[A-Za-z_][A-Za-z0-9_.]{0,71}\z") || member.Contains("..")
              || sequence < 1 || MsiRecordGetInteger(record, 3) != expectedBytes) {
              throw new InvalidDataException("FILE_METADATA_INVALID");
            }
          } finally { MsiCloseHandle(record); }
        }
      } finally { MsiCloseHandle(view); }
      if (member == null) throw new InvalidDataException("FILE_MISSING");
      string cabinet = null;
      int lowerSequence = 0;
      view = Query(database, "SELECT LastSequence, Cabinet FROM Media ORDER BY DiskId", 0);
      try {
        int rows = 0;
        uint record;
        while (Next(view, out record)) {
          try {
            if (++rows > 128) throw new InvalidDataException("MEDIA_ROWS_LIMIT");
            int upperSequence = MsiRecordGetInteger(record, 1);
            if (upperSequence < lowerSequence) throw new InvalidDataException("MEDIA_SEQUENCE_INVALID");
            if (sequence > lowerSequence && sequence <= upperSequence) cabinet = Text(record, 2);
            lowerSequence = upperSequence;
          } finally { MsiCloseHandle(record); }
        }
      } finally { MsiCloseHandle(view); }
      if (cabinet == null || !Regex.IsMatch(cabinet, @"\A#[A-Za-z_][A-Za-z0-9_.-]{0,61}\z")) {
        throw new InvalidDataException("EMBEDDED_CABINET_MISSING");
      }
      uint parameter = MsiCreateRecord(1);
      if (parameter == 0) throw new InvalidOperationException("RECORD_CREATE_FAILED");
      try {
        Check(MsiRecordSetStringW(parameter, 1, cabinet.Substring(1)));
        view = Query(database, "SELECT Data FROM _Streams WHERE Name = ?", parameter);
        try {
          uint record;
          if (!Next(view, out record)) throw new InvalidDataException("CABINET_STREAM_MISSING");
          try {
            uint bytes = MsiRecordDataSize(record, 1);
            if (bytes < 36 || bytes > new FileInfo(msi).Length || bytes > 33554432) {
              throw new InvalidDataException("CABINET_SIZE_INVALID");
            }
            using (var stream = new FileStream(output, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
              byte[] buffer = new byte[65536];
              long total = 0;
              while (true) {
                uint count = (uint)buffer.Length;
                Check(MsiRecordReadStream(record, 1, buffer, ref count));
                if (count == 0) break;
                total += count;
                if (count > buffer.Length || total > bytes) throw new InvalidDataException("CABINET_STREAM_OVERFLOW");
                stream.Write(buffer, 0, (int)count);
              }
              if (total != bytes) throw new InvalidDataException("CABINET_STREAM_TRUNCATED");
            }
            return new DshMsiEntry { Member = member, Bytes = expectedBytes, CabinetBytes = bytes };
          } finally { MsiCloseHandle(record); }
        } finally { MsiCloseHandle(view); }
      } finally { MsiCloseHandle(parameter); }
    } finally { MsiCloseHandle(database); }
  }
}
'@
  $result = [DshReadOnlyMsi]::Read($env:DSH_MSI_SOURCE, $env:DSH_MSI_CABINET, $env:DSH_MSI_BINARY, [int]$env:DSH_MSI_BYTES)
  $result | ConvertTo-Json -Compress
} catch {
  [Console]::Error.WriteLine('DSH_MSI_READ_FAILED')
  exit 1
}
`;
const READ_MSI_ZIP = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $zip = [System.IO.Compression.ZipFile]::OpenRead($env:DSH_MSI_ZIP)
  try {
    if ($zip.Entries.Count -lt 1 -or $zip.Entries.Count -gt 128) { throw 'ZIP_ENTRIES_LIMIT' }
    $selected = $null
    [long]$total = 0
    foreach ($entry in $zip.Entries) {
      $name = $entry.FullName.Replace('\', '/')
      $segments = $name.TrimEnd('/').Split('/')
      if ($name.StartsWith('/') -or $name.Contains(':') -or $segments -contains '..' -or $segments -contains '.' -or $segments -contains '') { throw 'ZIP_PATH_INVALID' }
      if (($entry.ExternalAttributes -band 0x400) -ne 0 -or (($entry.ExternalAttributes -shr 16) -band 0xF000) -eq 0xA000) { throw 'ZIP_LINK_INVALID' }
      if ($entry.Length -lt 0 -or $entry.Length -gt (33554432 - $total)) { throw 'ZIP_SIZE_LIMIT' }
      $total += $entry.Length
      if (-not $name.EndsWith('/') -and $name.EndsWith('.msi', [System.StringComparison]::OrdinalIgnoreCase)) {
        if ($null -ne $selected -or $entry.Length -lt 1) { throw 'ZIP_MSI_INVALID' }
        $selected = $entry
      }
    }
    if ($null -eq $selected) { throw 'ZIP_MSI_MISSING' }
    if (([System.IO.File]::GetAttributes([System.IO.Path]::GetDirectoryName($env:DSH_MSI_OUTPUT)) -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'ZIP_PARENT_INVALID' }
    $zipEntryStream = $selected.Open()
    try {
      $zipMsiOutput = [System.IO.File]::Open($env:DSH_MSI_OUTPUT, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
      try {
        $buffer = New-Object byte[] 65536
        [long]$written = 0
        while (($count = $zipEntryStream.Read($buffer, 0, $buffer.Length)) -gt 0) {
          $written += $count
          if ($written -gt $selected.Length -or $written -gt 33554432) { throw 'ZIP_STREAM_OVERFLOW' }
          $zipMsiOutput.Write($buffer, 0, $count)
        }
        if ($written -ne $selected.Length) { throw 'ZIP_STREAM_TRUNCATED' }
      } finally { $zipMsiOutput.Dispose() }
    } finally { $zipEntryStream.Dispose() }
  } finally { $zip.Dispose() }
  [Console]::WriteLine('DSH_MSI_ZIP_READY')
} catch {
  [Console]::Error.WriteLine('DSH_MSI_ZIP_FAILED')
  exit 1
}
`;
const READ_MSI_CABINET_FILE = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
[assembly: DefaultDllImportSearchPaths(DllImportSearchPath.System32)]

public static class DshReadOnlyCabinet {
  private const uint CabinetInfo = 0x10;
  private const uint FileInCabinet = 0x11;
  private const uint NeedNewCabinet = 0x12;
  private const uint FileExtracted = 0x13;
  private const uint FileopAbort = 0;
  private const uint FileopDoit = 1;
  private const uint FileopSkip = 2;
  private const uint InvalidData = 13;
  private const int MaxPath = 260;

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct FileInCabinetInfo {
    public IntPtr NameInCabinet;
    public uint FileSize;
    public uint Win32Error;
    public ushort DosDate;
    public ushort DosTime;
    public ushort DosAttribs;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = MaxPath)]
    public string FullTargetName;
  }
  [StructLayout(LayoutKind.Sequential)]
  private struct FilePaths {
    public IntPtr Target;
    public IntPtr Source;
    public uint Win32Error;
    public uint Flags;
  }
  [UnmanagedFunctionPointer(CallingConvention.Winapi)]
  private delegate uint CabinetCallback(IntPtr context, uint notification, IntPtr param1, IntPtr param2);
  [DllImport("setupapi.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool SetupIterateCabinetW(string cabinet, uint reserved, CabinetCallback callback, IntPtr context);

  public static void Extract(string cabinet, string directory, string wanted, int expectedBytes) {
    if (!Regex.IsMatch(wanted, @"\A[A-Za-z_][A-Za-z0-9_.]{0,71}\z") || wanted.Contains("..")
      || expectedBytes < 1 || !Path.IsPathRooted(cabinet) || !Path.IsPathRooted(directory)) {
      throw new InvalidDataException("CABINET_INPUT_INVALID");
    }
    if (!Directory.Exists(directory) || (File.GetAttributes(directory) & FileAttributes.ReparsePoint) != 0
      || Directory.GetFileSystemEntries(directory).Length != 0) {
      throw new InvalidDataException("CABINET_DESTINATION_INVALID");
    }
    string target = Path.GetFullPath(Path.Combine(directory, wanted));
    string source = Path.GetFullPath(cabinet);
    if (target.Length >= MaxPath || (File.GetAttributes(source) & (FileAttributes.ReparsePoint | FileAttributes.Directory)) != 0) {
      throw new InvalidDataException("CABINET_PATH_INVALID");
    }
    int targetOffset = Marshal.OffsetOf(typeof(FileInCabinetInfo), "FullTargetName").ToInt32();
    if (targetOffset != IntPtr.Size + 14) throw new InvalidDataException("CABINET_ABI_INVALID");
    int matched = 0;
    int entries = 0;
    int cabinets = 0;
    bool completed = false;
    bool callbackFailed = false;
    CabinetCallback callback = delegate(IntPtr context, uint notification, IntPtr param1, IntPtr param2) {
      try {
        if (notification == CabinetInfo) {
          if (++cabinets > 1) throw new InvalidDataException("CABINET_CONTINUATION_INVALID");
          return 0;
        }
        if (notification == NeedNewCabinet) throw new InvalidDataException("CABINET_CONTINUATION_INVALID");
        if (notification == FileInCabinet) {
          if (++entries > 4096 || param1 == IntPtr.Zero) throw new InvalidDataException("CABINET_ENTRIES_INVALID");
          var entry = (FileInCabinetInfo)Marshal.PtrToStructure(param1, typeof(FileInCabinetInfo));
          string name = Marshal.PtrToStringUni(entry.NameInCabinet);
          if (!String.Equals(name, wanted, StringComparison.Ordinal)) return FileopSkip;
          if (++matched != 1 || entry.FileSize != (uint)expectedBytes || entry.Win32Error != 0
            || (entry.DosAttribs & 0x410) != 0 || File.Exists(target) || Directory.Exists(target)
            || (File.GetAttributes(directory) & FileAttributes.ReparsePoint) != 0) {
            throw new InvalidDataException("CABINET_MEMBER_INVALID");
          }
          char[] path = new char[MaxPath];
          target.CopyTo(0, path, 0, target.Length);
          Marshal.Copy(path, 0, IntPtr.Add(param1, targetOffset), MaxPath);
          return FileopDoit;
        }
        if (notification == FileExtracted) {
          if (param1 == IntPtr.Zero) throw new InvalidDataException("CABINET_RESULT_INVALID");
          var result = (FilePaths)Marshal.PtrToStructure(param1, typeof(FilePaths));
          if (completed || matched != 1 || result.Win32Error != 0
            || !String.Equals(Marshal.PtrToStringUni(result.Target), target, StringComparison.OrdinalIgnoreCase)
            || !String.Equals(Marshal.PtrToStringUni(result.Source), source, StringComparison.OrdinalIgnoreCase)) {
            throw new InvalidDataException("CABINET_RESULT_INVALID");
          }
          completed = true;
          return 0;
        }
        throw new InvalidDataException("CABINET_NOTIFICATION_INVALID");
      } catch (Exception) {
        callbackFailed = true;
        return notification == FileInCabinet ? FileopAbort : InvalidData;
      }
    };
    bool success = SetupIterateCabinetW(source, 0, callback, IntPtr.Zero);
    int error = success ? 0 : Marshal.GetLastWin32Error();
    GC.KeepAlive(callback);
    if (callbackFailed || !success || matched != 1 || !completed) {
      throw new InvalidDataException("CABINET_EXTRACTION_FAILED_" + error);
    }
    if (!File.Exists(target) || (File.GetAttributes(target) & (FileAttributes.ReparsePoint | FileAttributes.Directory)) != 0
      || new FileInfo(target).Length != expectedBytes || Directory.GetFileSystemEntries(directory).Length != 1) {
      throw new InvalidDataException("CABINET_OUTPUT_INVALID");
    }
  }
}
'@
  [DshReadOnlyCabinet]::Extract($env:DSH_CAB_SOURCE, $env:DSH_CAB_DESTINATION, $env:DSH_CAB_MEMBER, [int]$env:DSH_CAB_BYTES)
  [Console]::WriteLine('DSH_MSI_CABINET_READY')
} catch {
  [Console]::Error.WriteLine('DSH_MSI_CABINET_FAILED')
  exit 1
}
`;
/** Resolve Windows built-in tools without inheriting a PATH-selected replacement. */
function cpolarWindowsSystemTool(name) {
	const root = process.env.SystemRoot ?? process.env.WINDIR;
	if (root === void 0 || !win32.isAbsolute(root) || root.startsWith("\\\\")) throw new WindowsMsiExtractionError("tools", 0, "SYSTEM_ROOT_UNAVAILABLE");
	return name === "powershell.exe" ? win32.join(root, "System32", "WindowsPowerShell", "v1.0", name) : win32.join(root, "System32", name);
}
function safeCommandDetails(error) {
	if (error === null || typeof error !== "object") return {};
	let descriptors;
	try {
		descriptors = Object.getOwnPropertyDescriptors(error);
	} catch (_error) {
		return {};
	}
	const code = descriptors.code?.value;
	const signal = descriptors.signal?.value;
	const killed = descriptors.killed?.value;
	const deadlineMs = descriptors.deadlineMs?.value;
	return {
		...code === null || typeof code === "number" && Number.isSafeInteger(code) || typeof code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/u.test(code) ? { code } : {},
		...signal === null || typeof signal === "string" && /^SIG[A-Z0-9]{1,16}$/u.test(signal) ? { signal } : {},
		...typeof killed === "boolean" ? { killed } : {},
		...typeof deadlineMs === "number" && Number.isSafeInteger(deadlineMs) && deadlineMs >= 0 ? { deadlineMs } : {}
	};
}
/** Execute one system extraction tool with a fixed deadline; distinguish an unavailable executable from a rejected artifact. */
async function runCpolarWindowsTool(name, args, env) {
	const started = performance$1.now();
	try {
		return await execFileText(cpolarWindowsSystemTool(name), args, {
			windowsHide: true,
			timeout: 12e4,
			maxBuffer: 16384,
			...env === void 0 ? {} : { env }
		});
	} catch (error) {
		if (error instanceof WindowsMsiExtractionError) throw error;
		const details = {
			...safeCommandDetails(error),
			deadlineMs: 12e4
		};
		if (details.code === "ENOENT") throw new WindowsMsiExtractionError("tools", Math.max(0, Math.round(performance$1.now() - started)), details.code, details);
		throw Object.assign(/* @__PURE__ */ new Error("Windows cpolar extraction command failed"), details);
	}
}
/** Classify extraction failures without retaining raw command output, arguments or paths. */
async function cpolarWindowsExtractionStep(name, operation) {
	const started = performance$1.now();
	try {
		return await operation();
	} catch (error) {
		if (error instanceof WindowsMsiExtractionError) throw error;
		const details = safeCommandDetails(error);
		throw new WindowsMsiExtractionError(name, Math.max(0, Math.round(performance$1.now() - started)), details.code, details);
	}
}
/**
* Read the verified Windows ZIP into a fixed MSI file using Unicode-aware .NET paths, without installer actions.
* @param archive - Absolute path to the pinned, size/hash-verified ZIP.
* @param destination - Owned, non-linked staging directory for a new installer.msi.
* @returns Absolute path to the extracted ordinary MSI file.
*/
async function extractWindowsMsiArchive(archive, destination) {
	return cpolarWindowsExtractionStep("archive", async () => {
		if (process.platform !== "win32" || !isAbsolute(archive) || !isAbsolute(destination)) throw new Error("invalid ZIP input");
		const parent = await lstat(destination);
		if (!parent.isDirectory() || parent.isSymbolicLink()) throw new Error("invalid ZIP destination");
		const msi = join(destination, "installer.msi");
		const { stdout } = await runCpolarWindowsTool("powershell.exe", [
			"-NoLogo",
			"-NoProfile",
			"-NonInteractive",
			"-EncodedCommand",
			Buffer.from(READ_MSI_ZIP, "utf16le").toString("base64")
		], {
			...process.env,
			DSH_MSI_ZIP: archive,
			DSH_MSI_OUTPUT: msi
		});
		if (stdout.trim() !== "DSH_MSI_ZIP_READY") throw new Error("invalid ZIP reader output");
		const info = await lstat(msi);
		if (!info.isFile() || info.isSymbolicLink() || info.size < 1 || info.size > 33554432) throw new Error("invalid extracted MSI");
		return msi;
	});
}
/** Read one executable from an embedded MSI cabinet; never execute installer actions or alter system installation state. */
async function extractWindowsMsiBinary(msi, destination, executableName, expectedBytes) {
	if (process.platform !== "win32" || !isAbsolute(msi) || !isAbsolute(destination) || !/^[A-Za-z0-9_-]+\.exe$/u.test(executableName) || !Number.isSafeInteger(expectedBytes) || expectedBytes < 1) throw new WindowsMsiExtractionError("file", 0, "INPUT_INVALID");
	const cabinet = join(destination, "component.cab");
	const extracted = join(destination, "cabinet");
	const metadata = await cpolarWindowsExtractionStep("database", async () => {
		const { stdout } = await runCpolarWindowsTool("powershell.exe", [
			"-NoLogo",
			"-NoProfile",
			"-NonInteractive",
			"-EncodedCommand",
			Buffer.from(READ_MSI_CABINET, "utf16le").toString("base64")
		], {
			...process.env,
			DSH_MSI_SOURCE: msi,
			DSH_MSI_CABINET: cabinet,
			DSH_MSI_BINARY: executableName,
			DSH_MSI_BYTES: String(expectedBytes)
		});
		const value = JSON.parse(stdout.trim());
		if (value === null || typeof value !== "object" || !("Member" in value) || typeof value.Member !== "string" || !/^[A-Za-z_][A-Za-z0-9_.]{0,71}$/u.test(value.Member) || value.Member.includes("..") || !("Bytes" in value) || value.Bytes !== expectedBytes || !("CabinetBytes" in value) || typeof value.CabinetBytes !== "number" || !Number.isSafeInteger(value.CabinetBytes) || value.CabinetBytes < 36 || value.CabinetBytes > 33554432) throw new Error("invalid cabinet metadata");
		const info = await lstat(cabinet);
		if (!info.isFile() || info.isSymbolicLink() || info.size !== value.CabinetBytes) throw new Error("invalid cabinet file");
		return {
			member: value.Member,
			cabinetBytes: value.CabinetBytes
		};
	});
	await cpolarWindowsExtractionStep("cabinet", async () => {
		await mkdir(extracted, { mode: 448 });
		const { stdout } = await runCpolarWindowsTool("powershell.exe", [
			"-NoLogo",
			"-NoProfile",
			"-NonInteractive",
			"-EncodedCommand",
			Buffer.from(READ_MSI_CABINET_FILE, "utf16le").toString("base64")
		], {
			...process.env,
			DSH_CAB_SOURCE: cabinet,
			DSH_CAB_DESTINATION: extracted,
			DSH_CAB_MEMBER: metadata.member,
			DSH_CAB_BYTES: String(expectedBytes)
		});
		if (stdout.trim() !== "DSH_MSI_CABINET_READY") throw new Error("invalid cabinet reader output");
	});
	await cpolarWindowsExtractionStep("file", async () => {
		const entries = await readdir(extracted);
		if (entries.length !== 1 || entries[0] !== metadata.member) throw new Error("unexpected cabinet members");
		const binary = join(extracted, metadata.member);
		const info = await lstat(binary);
		if (!info.isFile() || info.isSymbolicLink() || info.size !== expectedBytes) throw new Error("invalid extracted binary");
		await copyFile(binary, join(destination, executableName));
	});
}
//#endregion
//#region src/cpolar-component.ts
const CPOLAR_VERSION = "3.3.18";
/** Pinned official cpolar release metadata for supported desktop targets. */
const CPOLAR_COMPONENT_RELEASES = Object.freeze(Object.fromEntries([
	{
		version: CPOLAR_VERSION,
		platform: "win32",
		arch: "x64",
		downloadUrl: `https://www.cpolar.com/static/downloads/releases/${CPOLAR_VERSION}/cpolar-stable-windows-amd64-setup.zip`,
		downloadBytes: 7603505,
		downloadSha256: "fb8cf60289058ee26079f995d2eeea0b21768a742d90c93015afe96e83428830",
		executableName: "cpolar.exe",
		executableBytes: 19637680,
		executableSha256: "b2d865ee505e842d22ceca5493a872efa893a79b079a7a8ee2bd3aa5343a5c41",
		archiveKind: "msi-zip"
	},
	{
		version: CPOLAR_VERSION,
		platform: "linux",
		arch: "x64",
		downloadUrl: `https://www.cpolar.com/static/downloads/releases/${CPOLAR_VERSION}/cpolar-stable-linux-amd64.tar.gz`,
		downloadBytes: 7404781,
		downloadSha256: "5cd3320c4369928ccb509c4f5fa2ec3b86151ead77e1b77c1694aa64c43e32e7",
		executableName: "cpolar",
		executableBytes: 19328632,
		executableSha256: "c076e1109372a3f88031841c5989030e49b6871b54aee3260c796da9122dec05",
		archiveKind: "tar.gz"
	},
	{
		version: CPOLAR_VERSION,
		platform: "linux",
		arch: "arm64",
		downloadUrl: `https://www.cpolar.com/static/downloads/releases/${CPOLAR_VERSION}/cpolar-stable-linux-arm64.tar.gz`,
		downloadBytes: 6855666,
		downloadSha256: "8a61a97983f18ae5ffb4b8bac4c9b3d8e2399a6ee101844e7b0b30d7f326157c",
		executableName: "cpolar",
		executableBytes: 19017169,
		executableSha256: "8d76a1b7e518df45f387f107c7a428079c67ecd9b971a2915c53b947ea9b443a",
		archiveKind: "tar.gz"
	}
].map((release) => [`${release.platform}-${release.arch}`, Object.freeze(release)])));
/**
* Canonical release metadata. New code should select from
* {@link CPOLAR_COMPONENT_RELEASES} by platform and architecture; this alias
* preserves the original Windows x64 entry for existing callers.
*/
const CPOLAR_COMPONENT_RELEASE = CPOLAR_COMPONENT_RELEASES["win32-x64"];
const DOWNLOAD_PAGE$1 = "https://www.cpolar.com/download";
const SIGNUP_URL = "https://dashboard.cpolar.com/signup";
const DASHBOARD_URL = "https://dashboard.cpolar.com/auth";
const TERMS_URL$1 = "https://www.cpolar.com/tos";
function inside$2(parent, child) {
	const candidate = relative(parent, child);
	return candidate !== "" && !candidate.startsWith("..") && !isAbsolute(candidate);
}
async function sha256$1(file) {
	return createHash("sha256").update(await readFile(file)).digest("hex");
}
async function regularFile$1(file, expectedBytes) {
	try {
		const stat = await lstat(file);
		return stat.isFile() && !stat.isSymbolicLink() && (expectedBytes === void 0 || stat.size === expectedBytes);
	} catch (error) {
		if (error.code === "ENOENT") return false;
		throw error;
	}
}
async function installStep(code, operation) {
	try {
		return await operation();
	} catch (error) {
		if (error instanceof Error && error.message.startsWith("cpolar_")) throw error;
		throw new Error(code, { cause: error });
	}
}
async function pathExists(path) {
	try {
		await lstat(path);
		return true;
	} catch (error) {
		if (error.code === "ENOENT") return false;
		throw error;
	}
}
/** Replace only this version's verified binary, retaining the previous directory until promotion succeeds. */
async function publishVerifiedCpolarExecutable(extracted, componentRoot, componentStorage, executableName, operations = {}) {
	if (dirname(componentStorage) !== componentRoot || !inside$2(componentRoot, componentStorage) || basename(executableName) !== executableName || executableName === "." || executableName === "..") throw new Error("cpolar component storage escaped its private root");
	const move = async (from, to) => {
		await assertManagedParents(componentRoot, from, "cpolar");
		await assertManagedParents(componentRoot, to, "cpolar");
		if (operations.move === void 0) await renameManagedPath(componentRoot, from, to, "cpolar");
		else await operations.move(from, to);
	};
	const remove = operations.remove ?? ((path) => removeManagedTree(componentRoot, path, "cpolar"));
	const candidate = join(componentRoot, `.install-${randomBytes(12).toString("hex")}`);
	const backup = join(componentRoot, `.previous-${randomBytes(12).toString("hex")}`);
	let backupContainsPrevious = false;
	let replacementInstalled = false;
	try {
		await ensureManagedDirectory(componentRoot, candidate, "cpolar");
		await copyFile(extracted, join(candidate, executableName));
		await chmod(join(candidate, executableName), 448);
		if (await pathExists(componentStorage)) {
			await move(componentStorage, backup);
			backupContainsPrevious = true;
		}
		try {
			await move(candidate, componentStorage);
			replacementInstalled = true;
		} catch (error) {
			if (backupContainsPrevious) try {
				await move(backup, componentStorage);
				backupContainsPrevious = false;
			} catch (rollbackError) {
				process.emitWarning(`cpolar previous component remains at ${backup}; automatic rollback failed`, { code: "DSH_MOBILE_CPOLAR_ROLLBACK_FAILED" });
				throw new Error("cpolar_storage_failed", { cause: new AggregateError([error, rollbackError]) });
			}
			throw error;
		}
	} finally {
		try {
			await remove(candidate);
		} catch {
			process.emitWarning(`cpolar temporary component remains at ${candidate}; cleanup failed`, { code: "DSH_MOBILE_CPOLAR_CLEANUP_FAILED" });
		}
		if (replacementInstalled && backupContainsPrevious) try {
			await remove(backup);
		} catch {
			process.emitWarning(`cpolar previous component remains at ${backup}; cleanup failed`, { code: "DSH_MOBILE_CPOLAR_CLEANUP_FAILED" });
		}
	}
}
/** Remove only this install's staging directory without replacing a preceding failure. */
async function cleanupCpolarInstallStaging(staging, installFailed, remove = (path) => removeManagedTree(dirname(path), path, "cpolar")) {
	try {
		await remove(staging);
	} catch (error) {
		if (installFailed) {
			process.emitWarning(`cpolar staging directory remains at ${staging}; cleanup failed`, { code: "DSH_MOBILE_CPOLAR_CLEANUP_FAILED" });
			return;
		}
		throw new Error("cpolar_storage_failed", { cause: error });
	}
}
async function run$2(file, args) {
	await new Promise((resolveRun, reject) => {
		execFile(file, [...args], {
			windowsHide: true,
			timeout: 12e4
		}, (error) => {
			if (error === null) resolveRun();
			else reject(error);
		});
	});
}
async function defaultFetchArtifact$1(url, signal, expectedBytes) {
	return downloadPinnedArtifact({
		url,
		expectedBytes,
		errorPrefix: "cpolar",
		signal
	});
}
async function extractWindowsMsi(archive, destination, executableName, expectedBytes) {
	if (process.platform !== "win32") throw new Error("cpolar_component_unsupported");
	const unpacked = join(destination, "archive");
	await cpolarWindowsExtractionStep("archive", () => mkdir(unpacked, { mode: 448 }));
	await extractWindowsMsiBinary(await extractWindowsMsiArchive(archive, unpacked), destination, executableName, expectedBytes);
}
async function extractLinuxTarball(archive, destination, executableName) {
	const unpacked = join(destination, "archive");
	await mkdir(unpacked, {
		recursive: true,
		mode: 448
	});
	await run$2(process.platform === "win32" ? cpolarWindowsSystemTool("tar.exe") : "tar", [
		"-xzf",
		archive,
		"-C",
		unpacked
	]);
	const executableRelative = (await readdir(unpacked, { recursive: true })).find((entry) => basename(entry).toLowerCase() === executableName.toLowerCase());
	if (executableRelative === void 0) throw new Error("cpolar_executable_missing");
	await copyFile(join(unpacked, executableRelative), join(destination, executableName));
}
async function defaultExtractArtifact$1(archive, destination, release) {
	if (release.archiveKind === "tar.gz") return extractLinuxTarball(archive, destination, release.executableName);
	return extractWindowsMsi(archive, destination, release.executableName, release.executableBytes);
}
/** Validate a cpolar Authtoken before it crosses the durable-file boundary. */
function validateCpolarAuthtoken(value) {
	if (typeof value !== "string" || value.length < 20 || value.length > 512 || /[\s\u0000-\u001f\u007f]/u.test(value)) throw new Error("cpolar_authtoken_invalid");
	return value;
}
/** Owns the optional cpolar binary and account configuration inside DSH Mobile state. */
var CpolarComponentManager = class {
	executable;
	configFile;
	componentRoot;
	componentStorage;
	stateRoot;
	logRoot;
	stagingRoot;
	stateDirectory;
	platform;
	arch;
	release;
	fetchArtifact;
	extractArtifact;
	installed = false;
	configured = false;
	errorCode;
	queue = Promise.resolve();
	constructor(options) {
		if (!isAbsolute(options.stateDirectory)) throw new Error("cpolar state directory must be absolute");
		const stateDirectory = resolve(options.stateDirectory);
		this.stateDirectory = stateDirectory;
		this.platform = options.platform ?? process.platform;
		this.arch = options.arch ?? process.arch;
		this.release = CPOLAR_COMPONENT_RELEASES[`${this.platform}-${this.arch}`];
		this.componentRoot = join(stateDirectory, "components", "cpolar");
		this.componentStorage = join(this.componentRoot, this.release?.version ?? CPOLAR_VERSION);
		this.executable = join(this.componentStorage, this.release?.executableName ?? "cpolar");
		this.stateRoot = join(stateDirectory, "state", "cpolar");
		this.configFile = join(this.stateRoot, "cpolar.yml");
		this.logRoot = join(stateDirectory, "logs", "cpolar");
		this.stagingRoot = join(stateDirectory, "staging", "cpolar");
		for (const child of [
			this.componentRoot,
			this.componentStorage,
			this.stateRoot,
			this.logRoot,
			this.stagingRoot
		]) if (!inside$2(stateDirectory, child)) throw new Error("cpolar component path escaped its state directory");
		const release = this.release;
		this.fetchArtifact = options.fetchArtifact ?? ((url, signal) => defaultFetchArtifact$1(url, signal, release?.downloadBytes ?? 0));
		this.extractArtifact = options.extractArtifact ?? ((archive, destination) => {
			if (release === void 0) throw new Error("cpolar_component_unsupported");
			return defaultExtractArtifact$1(archive, destination, release);
		});
	}
	/** Inspect the managed binary and configuration without using global cpolar state. */
	async initialize() {
		const release = this.release;
		this.installed = false;
		this.configured = false;
		this.errorCode = void 0;
		try {
			await assertManagedParents(this.stateDirectory, this.executable, "cpolar");
			await assertManagedParents(this.stateDirectory, this.configFile, "cpolar");
			this.installed = release !== void 0 && await regularFile$1(this.executable, release.executableBytes);
			if (this.installed && release !== void 0 && await sha256$1(this.executable) !== release.executableSha256) {
				this.installed = false;
				this.errorCode = "cpolar_component_invalid";
			}
			this.configured = await regularFile$1(this.configFile);
			if (this.configured) await restrictPrivateFile(this.configFile);
		} catch (_error) {
			this.installed = false;
			this.configured = false;
			this.errorCode = "cpolar_component_invalid";
		}
	}
	/** Return a safe status that never includes the account token. */
	status() {
		const release = this.release ?? CPOLAR_COMPONENT_RELEASE;
		return Object.freeze({
			supported: this.release !== void 0,
			installed: this.installed,
			configured: this.configured,
			version: release.version,
			downloadBytes: release.downloadBytes,
			installedBytes: release.executableBytes,
			sourceUrl: release.downloadUrl,
			downloadPage: DOWNLOAD_PAGE$1,
			signupUrl: SIGNUP_URL,
			dashboardUrl: DASHBOARD_URL,
			termsUrl: TERMS_URL$1,
			storagePath: this.componentRoot,
			...this.errorCode === void 0 ? {} : { errorCode: this.errorCode }
		});
	}
	/** Download and verify cpolar, reading archive data without running installer actions. */
	install() {
		return this.enqueue(async () => {
			const release = this.release;
			if (release === void 0) throw new Error("cpolar_component_unsupported");
			await assertManagedParents(this.stateDirectory, this.executable, "cpolar");
			const staging = await installStep("cpolar_storage_failed", async () => {
				await ensureManagedDirectory(this.stateDirectory, this.stagingRoot, "cpolar");
				return mkdtemp(join(this.stagingRoot, "install-"));
			});
			let installFailed = false;
			try {
				const controller = new AbortController();
				const timeout = setTimeout(() => {
					controller.abort();
				}, 12e4);
				timeout.unref();
				let bytes;
				try {
					bytes = await installStep("cpolar_download_failed", () => this.fetchArtifact(release.downloadUrl, controller.signal));
				} catch (error) {
					if (controller.signal.aborted) throw new Error("cpolar_download_timeout", { cause: error });
					throw error;
				} finally {
					clearTimeout(timeout);
				}
				if (createHash("sha256").update(bytes).digest("hex") !== release.downloadSha256) throw new Error("cpolar_download_hash_mismatch");
				const archive = join(staging, release.archiveKind === "tar.gz" ? "cpolar.tar.gz" : "cpolar.zip");
				await installStep("cpolar_storage_failed", () => writeFile(archive, bytes, {
					flag: "wx",
					mode: 384
				}));
				await installStep("cpolar_extract_failed", () => this.extractArtifact(archive, staging));
				const extracted = join(staging, release.executableName);
				if (!await installStep("cpolar_extract_failed", async () => await regularFile$1(extracted, release.executableBytes) && await sha256$1(extracted) === release.executableSha256)) throw new Error("cpolar_executable_hash_mismatch");
				await installStep("cpolar_storage_failed", async () => {
					await ensureManagedDirectory(this.stateDirectory, this.componentRoot, "cpolar");
					await assertManagedParents(this.stateDirectory, this.executable, "cpolar");
					await publishVerifiedCpolarExecutable(extracted, this.componentRoot, this.componentStorage, release.executableName);
				});
				this.installed = true;
				this.errorCode = void 0;
			} catch (error) {
				installFailed = true;
				try {
					await assertManagedParents(this.stateDirectory, this.executable, "cpolar");
					this.installed = await regularFile$1(this.executable, release.executableBytes) && await sha256$1(this.executable) === release.executableSha256;
				} catch (_inspectionError) {
					this.installed = false;
				}
				throw error;
			} finally {
				await cleanupCpolarInstallStaging(staging, installFailed, (path) => removeManagedTree(this.stateDirectory, path, "cpolar"));
			}
		});
	}
	/** Store only the cpolar token in a private, self-update-disabled configuration. */
	configure(authtoken) {
		return this.enqueue(async () => {
			const token = validateCpolarAuthtoken(authtoken);
			const body = `authtoken: ${JSON.stringify(token)}\nconsole_ui: false\nupdate: false\ninspect_db_size: -1\n`;
			await writeManagedPrivateFile(this.stateDirectory, this.configFile, body, "cpolar");
			this.configured = true;
			this.errorCode = void 0;
		});
	}
	/** Remove every cpolar file owned by DSH Mobile without touching global state. */
	purge() {
		return this.enqueue(async () => {
			await removeManagedPaths(this.stateDirectory, [
				this.componentRoot,
				this.stateRoot,
				this.logRoot,
				this.stagingRoot
			], "cpolar");
			this.installed = false;
			this.configured = false;
			this.errorCode = void 0;
		});
	}
	enqueue(operation) {
		const task = this.queue.then(operation, operation);
		this.queue = task.then(() => void 0, () => void 0);
		return task.then(() => this.status());
	}
};
//#endregion
//#region src/frp-template.ts
/** Loopback-only HTTP vhost port used between Caddy and frps. */
const FRP_VHOST_HTTP_PORT = 7080;
/** Caddy snippet owned entirely by DSH Mobile; the main Caddyfile only imports it. */
const FRP_CADDY_SNIPPET_PATH = "/etc/caddy/dsh-mobile-dsh.caddy";
/** First line of the owned snippet; also the legacy whole-file marker. */
const FRP_CADDY_SNIPPET_MARKER = "# Managed by DSH Mobile - snippet, safe to delete";
/** Exact line the main Caddyfile must contain (uncommented) for the site to load. */
const FRP_CADDY_IMPORT_LINE = `import ${FRP_CADDY_SNIPPET_PATH}`;
function publicIpv4Address(value) {
	const parts = value.split(".");
	return parts.length === 4 && parts.every((part) => /^(?:0|[1-9][0-9]{0,2})$/u.test(part) && Number(part) <= 255);
}
function publicDnsHostname(value) {
	return value.length <= 253 && value.includes(".") && !/^[0-9.]+$/u.test(value) && !value.includes(":") && value.split(".").every((label) => label.length >= 1 && label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(label));
}
function parsePublicOrigin(publicOrigin) {
	let url;
	try {
		url = new URL(publicOrigin);
	} catch {
		throw new Error("frp_template_input_invalid");
	}
	if (url.protocol !== "https:" || url.port !== "" || url.pathname !== "/" || url.search !== "" || url.hash !== "" || url.username !== "" || url.password !== "" || !publicIpv4Address(url.hostname) && !publicDnsHostname(url.hostname)) throw new Error("frp_template_input_invalid");
	return url.hostname;
}
function resolveVhostHttpPort(options) {
	const port = options.vhostHttpPort ?? 7080;
	if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error("frp_template_input_invalid");
	return port;
}
/**
* A self-signed entry deliberately never reaches Caddy: the tunnel is a raw TCP
* passthrough and the DSH gateway is the TLS endpoint. Refuse loudly instead of
* emitting a Caddy site that would need the gateway's private CA on the VPS.
*/
function rejectSelfSignedCaddySite(options) {
	if (options.entryTls === "self-signed") throw new Error("frp_entry_tls_invalid");
}
/**
* Build the Caddy site for one public host (without markers or import wiring).
*
* The second parameter accepts either a bare certificate directory (the legacy
* signature) or a full {@link CaddySiteOptions} object, so existing callers keep
* working unchanged.
*/
function createCaddySite(publicHost, options = {}) {
	const resolved = typeof options === "string" ? { certDir: options } : options;
	rejectSelfSignedCaddySite(resolved);
	const certDir = resolved.certDir ?? "/var/lib/caddy/dsh-mobile-certs";
	const vhostHttpPort = resolveVhostHttpPort(resolved);
	if (publicIpv4Address(publicHost)) return [
		"{",
		`  default_sni ${publicHost}`,
		"}",
		"",
		`http://${publicHost} {`,
		`  redir https://${publicHost}{uri} permanent`,
		"}",
		"",
		`https://${publicHost} {`,
		`  tls ${certDir}/fullchain.pem ${certDir}/privkey.pem`,
		`  reverse_proxy 127.0.0.1:${String(vhostHttpPort)}`,
		"}",
		""
	].join("\n");
	if (!publicDnsHostname(publicHost)) throw new Error("frp_template_input_invalid");
	return [
		`${publicHost} {`,
		`  reverse_proxy 127.0.0.1:${String(vhostHttpPort)}`,
		"}",
		""
	].join("\n");
}
/** Manual certbot steps for a public-IPv4 origin (Caddy cannot issue IP certificates itself). */
function manualIpCertificateGuide(publicHost) {
	return [
		"# Public-IPv4 manual HTTPS: Caddy cannot issue IP certificates by itself.",
		"# On the VPS (Ubuntu/Debian, port 80 reachable from the internet), run once as root:",
		"#   apt-get install -y python3-venv",
		"#   python3 -m venv /opt/dsh-mobile/certbot-venv",
		"#   /opt/dsh-mobile/certbot-venv/bin/pip install 'certbot==5.8.0'",
		"#   systemctl stop caddy || true",
		`#   /opt/dsh-mobile/certbot-venv/bin/certbot certonly --standalone --preferred-profile shortlived --ip-address ${publicHost} --agree-tos --register-unsafely-without-email --non-interactive --keep-until-expiring`,
		"#   install -d -m 0750 -o caddy -g caddy /var/lib/caddy/dsh-mobile-certs",
		`#   install -m 0640 -o caddy -g caddy /etc/letsencrypt/live/${publicHost}/fullchain.pem /var/lib/caddy/dsh-mobile-certs/fullchain.pem`,
		`#   install -m 0640 -o caddy -g caddy /etc/letsencrypt/live/${publicHost}/privkey.pem /var/lib/caddy/dsh-mobile-certs/privkey.pem`,
		"#   systemctl start caddy",
		"# The site below already references those paths. Certificates last about 6 days: re-run certonly before expiry.",
		"#"
	].join("\n");
}
/**
* Build the only supported frps config and Caddy snippet from validated user inputs.
*
* Default `options` reproduce the upstream artefact byte for byte; `attach` mode
* passes the user's real vhost port, and `self-signed` is rejected because that
* mode publishes a raw TCP proxy instead of an HTTP vhost.
*/
function createRestrictedFrpServerTemplate(serverPort, token, publicOrigin, options = {}) {
	if (!Number.isSafeInteger(serverPort) || serverPort < 1 || serverPort > 65535 || token.length < 16 || token.length > 512 || /[\s\u0000-\u001f\u007f]/u.test(token)) throw new Error("frp_template_input_invalid");
	rejectSelfSignedCaddySite(options);
	const vhostHttpPort = resolveVhostHttpPort(options);
	const certDir = options.certDir ?? "/var/lib/caddy/dsh-mobile-certs";
	const publicHost = parsePublicOrigin(publicOrigin);
	const lines = [
		"# frps.toml — save as /etc/dsh-mobile/frps.toml, then start the frps service.",
		`bindPort = ${String(serverPort)}`,
		"proxyBindAddr = \"127.0.0.1\"",
		`vhostHTTPPort = ${String(vhostHttpPort)}`,
		"auth.method = \"token\"",
		`auth.token = ${JSON.stringify(token)}`,
		"",
		`# Caddy — save the site below as ${FRP_CADDY_SNIPPET_PATH},`,
		"# then make sure your Caddyfile contains exactly this line at the TOP of the file",
		"# (create the file with just this line if needed; globals must precede sites):",
		`#   ${FRP_CADDY_IMPORT_LINE}`,
		"# finally run: caddy validate --config /etc/caddy/Caddyfile && systemctl reload caddy",
		"# Uninstall later removes only this snippet file and the import line; your own Caddy content is kept.",
		`${FRP_CADDY_SNIPPET_MARKER}`,
		createCaddySite(publicHost, {
			certDir,
			vhostHttpPort
		}).trimEnd(),
		""
	];
	if (publicIpv4Address(publicHost)) lines.push(manualIpCertificateGuide(publicHost), "");
	return lines.join("\n");
}
//#endregion
//#region src/frp-config.ts
const MAX_SETTINGS_BYTES$1 = 8192;
/** Public entry port used by the self-signed TCP passthrough (never 443 by requirement).
* Re-numbered away from every legacy DSH Mobile port so coexisting plugin
* instances never collide: defaults are 3080/6666/3444/33080. */
const FRP_DEFAULT_PUBLIC_PORT = 38080;
/** Ports owned by other DSH Mobile listeners; the public entry may never reuse them. */
const FRP_RESERVED_PORTS = Object.freeze([
	3080,
	6666,
	3444,
	33080
]);
/** Every key `settings.json` may contain. Unknown keys stay rejected. */
const FRP_SETTINGS_KEYS = /* @__PURE__ */ new Set([
	"version",
	"serverAddress",
	"serverPort",
	"token",
	"publicOrigin",
	"mode",
	"entryTls",
	"vhostHttpPort",
	"publicPort"
]);
function hostname$2(value) {
	if (value.length > 253 || !value.includes(".")) return false;
	return value.split(".").every((label) => label.length >= 1 && label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(label));
}
/** Validate the FRP server hostname or IP address. */
function validateFrpServerAddress(value) {
	if (typeof value !== "string" || value !== value.trim() || value.length === 0 || value.length > 253 || /[\s\u0000-\u001f\u007f/\\@?#]/u.test(value)) throw new Error("frp_server_address_invalid");
	const normalized = value.toLowerCase().replace(/\.$/u, "");
	if (isIP(normalized) === 0 && !hostname$2(normalized)) throw new Error("frp_server_address_invalid");
	return normalized;
}
/** Validate the FRP control port. */
function validateFrpServerPort(value) {
	if (!Number.isSafeInteger(value) || Number(value) < 1 || Number(value) > 65535) throw new Error("frp_server_port_invalid");
	return Number(value);
}
/** Validate a high-entropy FRP token before durable storage. */
function validateFrpToken(value) {
	if (typeof value !== "string" || value.length < 16 || value.length > 512 || /[\s\u0000-\u001f\u007f]/u.test(value)) throw new Error("frp_token_invalid");
	return value;
}
/** Validate the public HTTPS origin used by Caddy and Android pairing. */
function validateFrpPublicOrigin(value) {
	if (typeof value !== "string" || value.length > 512) throw new Error("frp_public_origin_invalid");
	let url;
	try {
		url = new URL(value);
	} catch {
		throw new Error("frp_public_origin_invalid");
	}
	const publicHost = url.hostname;
	if (url.protocol !== "https:" || url.port !== "" || url.pathname !== "/" || url.search !== "" || url.hash !== "" || url.username !== "" || url.password !== "" || isIP(publicHost) !== 4 && !hostname$2(publicHost)) throw new Error("frp_public_origin_invalid");
	if (isIP(publicHost) === 4 && !isGloballyRoutableIpv4(publicHost)) throw new Error("frp_public_origin_invalid");
	return url.origin;
}
/** Validate the provisioning mode. */
function validateFrpMode(value) {
	if (value !== "deploy" && value !== "attach") throw new Error("frp_settings_invalid");
	return value;
}
/** Validate the entry TLS mode. */
function validateFrpEntryTls(value) {
	if (value !== "public-ip-cert" && value !== "self-signed") throw new Error("frp_entry_tls_invalid");
	return value;
}
function validatePort(value, rejectReserved) {
	if (!Number.isSafeInteger(value) || Number(value) < 1 || Number(value) > 65535) throw new Error("frp_settings_invalid");
	const port = Number(value);
	if (rejectReserved && FRP_RESERVED_PORTS.includes(port)) throw new Error("frp_settings_invalid");
	return port;
}
/** Validate the loopback vhost port of the target frps. */
function validateFrpVhostHttpPort(value) {
	return validatePort(value, false);
}
/** Validate the public entry port of the self-signed TCP proxy. */
function validateFrpPublicPort(value) {
	return validatePort(value, true);
}
/** Effective provisioning mode; an absent field keeps the upstream behaviour. */
function resolveFrpMode(settings) {
	return settings.mode ?? "deploy";
}
/** Effective entry TLS mode; an absent field keeps the upstream behaviour. */
function resolveFrpEntryTls(settings) {
	return settings.entryTls ?? "public-ip-cert";
}
/** Effective loopback vhost port; an absent field keeps the upstream behaviour. */
function resolveFrpVhostHttpPort(settings) {
	return settings.vhostHttpPort ?? 7080;
}
/** Effective public entry port of the self-signed passthrough. */
function resolveFrpPublicPort(settings) {
	return settings.publicPort ?? 38080;
}
/** Public HTTPS endpoint the user opens, independent of the frps control address. */
function resolveFrpEntryProbe(settings) {
	const origin = new URL(frpEntryOrigin(settings));
	return {
		host: origin.hostname,
		port: origin.port === "" ? 443 : Number(origin.port)
	};
}
/** HTTPS origin users actually open; the self-signed TCP entry is not on 443. */
function frpEntryOrigin(settings) {
	if (!isFrpSelfSignedIngress(settings)) return settings.publicOrigin;
	return `https://${new URL(settings.publicOrigin).hostname}:${String(resolveFrpPublicPort(settings))}`;
}
/** True when the gateway terminates TLS itself behind a raw frps TCP proxy. */
function isFrpSelfSignedIngress(settings) {
	return resolveFrpEntryTls(settings) === "self-signed";
}
/**
* Parse FRP settings at the loopback request and filesystem boundaries.
*
* Optional keys are kept only when supplied, so a legacy `settings.json` still
* round-trips byte for byte and every default stays the upstream behaviour.
* Two cross-field rules are enforced here because neither can be recovered later:
* the self-signed entry is a TCP passthrough and therefore attach-only, and
* attach mode with a public-CA entry must state the user's real vhost port —
* silently assuming 7080 would disable the plaintext-exposure gate.
*/
function parseFrpSettings(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("frp_settings_invalid");
	const record = value;
	if (Reflect.ownKeys(record).some((key) => !FRP_SETTINGS_KEYS.has(String(key)))) throw new Error("frp_settings_invalid");
	if (record.version !== void 0 && record.version !== 1) throw new Error("frp_settings_invalid");
	const mode = record.mode === void 0 ? void 0 : validateFrpMode(record.mode);
	const entryTls = record.entryTls === void 0 ? void 0 : validateFrpEntryTls(record.entryTls);
	const vhostHttpPort = record.vhostHttpPort === void 0 ? void 0 : validateFrpVhostHttpPort(record.vhostHttpPort);
	const publicPort = record.publicPort === void 0 ? void 0 : validateFrpPublicPort(record.publicPort);
	const resolvedMode = mode ?? "deploy";
	const resolvedEntryTls = entryTls ?? "public-ip-cert";
	if (resolvedEntryTls === "self-signed" && resolvedMode !== "attach") throw new Error("frp_entry_tls_invalid");
	if (resolvedMode === "attach" && resolvedEntryTls === "public-ip-cert" && vhostHttpPort === void 0) throw new Error("frp_attach_mode_requires_vhost_port");
	const publicOrigin = validateFrpPublicOrigin(record.publicOrigin);
	if (resolvedEntryTls === "self-signed" && isIP(new URL(publicOrigin).hostname) !== 4) throw new Error("frp_self_signed_requires_public_ipv4");
	return Object.freeze({
		version: 1,
		serverAddress: validateFrpServerAddress(record.serverAddress),
		serverPort: validateFrpServerPort(record.serverPort),
		token: validateFrpToken(record.token),
		publicOrigin,
		...mode === void 0 ? {} : { mode },
		...entryTls === void 0 ? {} : { entryTls },
		...vhostHttpPort === void 0 ? {} : { vhostHttpPort },
		...publicPort === void 0 ? {} : { publicPort }
	});
}
/**
* Merge a partial VPS request body with the saved configuration so a blank
* field keeps its saved value ("已保存时可留空"). Every merged field is still
* validated; with nothing saved and nothing supplied the result reports a
* missing configuration instead of silently deploying blanks.
*/
function mergeSavedFrpSettings(partial, saved) {
	const pick = (key) => {
		const supplied = partial[key];
		if (supplied === "" || supplied === void 0) return saved?.[key];
		return supplied;
	};
	const mode = pick("mode");
	const entryTls = pick("entryTls");
	const vhostHttpPort = pick("vhostHttpPort");
	const publicPort = pick("publicPort");
	const serverAddress = partial.serverAddress === "" || partial.serverAddress === void 0 ? saved?.serverAddress : partial.serverAddress;
	const merged = {
		serverAddress,
		serverPort: typeof partial.serverPort === "number" && Number.isSafeInteger(partial.serverPort) && partial.serverPort >= 1 ? partial.serverPort : saved?.serverPort,
		token: partial.token === "" || partial.token === void 0 ? saved?.token : partial.token,
		publicOrigin: partial.publicOrigin === "" || partial.publicOrigin === void 0 ? saved?.publicOrigin ?? (typeof serverAddress === "string" ? `https://${serverAddress}` : void 0) : partial.publicOrigin,
		...mode === "" || mode === void 0 ? {} : { mode },
		...entryTls === "" || entryTls === void 0 ? {} : { entryTls },
		...vhostHttpPort === "" || vhostHttpPort === void 0 ? {} : { vhostHttpPort },
		...publicPort === "" || publicPort === void 0 ? {} : { publicPort }
	};
	if (merged.serverAddress === void 0 && merged.serverPort === void 0 && merged.token === void 0 && merged.publicOrigin === void 0) throw new Error("frp_config_missing");
	return parseFrpSettings(merged);
}
/** Merge a VPS target (address and control port) with the saved configuration. */
function mergeSavedFrpTarget(partial, saved) {
	const serverAddress = partial.serverAddress === "" || partial.serverAddress === void 0 ? saved?.serverAddress : partial.serverAddress;
	const serverPort = typeof partial.serverPort === "number" && Number.isSafeInteger(partial.serverPort) && partial.serverPort >= 1 ? partial.serverPort : saved?.serverPort;
	if (serverAddress === void 0 || serverPort === void 0) throw new Error("frp_config_missing");
	return Object.freeze({
		serverAddress: validateFrpServerAddress(serverAddress),
		serverPort: validateFrpServerPort(serverPort)
	});
}
function tomlString(value) {
	return JSON.stringify(value);
}
/**
* Legacy proxy name, kept only as the default of {@link createFrpcToml}.
*
* A shared frps accepts one proxy per name across *all* its clients, so a fixed
* name let any other DSH installation — or a not yet reaped session of this one —
* own `dsh-mobile` first. frpc then logged `start error: proxy name [dsh-mobile]
* is already in use`, kept running without publishing the entry port, and the
* start-up self-check ended in `frp_start_timeout` ("the public endpoint did not
* become ready"). Product callers therefore pass an installation-derived name
* from {@link frpProxyName}; this constant only keeps the exported API and the
* byte-for-byte compatibility test working for legacy callers.
*/
const FRP_DEFAULT_PROXY_NAME = "dsh-mobile";
/**
* Validate a proxy name for the generated frpc configuration.
*
* frps accepts one proxy per name on the whole server, so the name must be a
* single safe token: no whitespace, no quotes, no path or bracket characters.
*/
function validateFrpProxyName(value) {
	if (typeof value !== "string" || value.length < 1 || value.length > 128 || !/^[A-Za-z0-9._-]+$/u.test(value)) throw new Error("frp_proxy_name_invalid");
	return value;
}
/**
* Proxy name for one DSH installation.
*
* Derived from the stable installation identity so two computers sharing one
* frps never register the same proxy, while a single installation keeps the
* same name across restarts (so its own stale registration is the only possible
* conflict, and that one expires with the frps heartbeat).
*/
function frpProxyName(instanceId) {
	if (typeof instanceId !== "string" || !/^[a-f0-9]{64}$/u.test(instanceId)) throw new Error("frp_instance_id_invalid");
	return `${FRP_DEFAULT_PROXY_NAME}-${instanceId.slice(0, 12)}`;
}
/**
* Build the single-purpose frpc configuration for the current loopback gateway.
*
* The default (public-CA) entry is an HTTP vhost behind Caddy and is emitted byte
* for byte as before. The self-signed entry cannot use a vhost at all: frps only
* forwards raw TCP, and the gateway terminates TLS on that connection.
*
* `proxyName` defaults to the legacy fixed name only for legacy callers; the
* provider and the attach preview always pass {@link frpProxyName}.
*/
function createFrpcToml(settings, localPort, proxyName = FRP_DEFAULT_PROXY_NAME) {
	if (!Number.isSafeInteger(localPort) || localPort < 1 || localPort > 65535) throw new Error("frp_local_port_invalid");
	const header = [
		`serverAddr = ${tomlString(settings.serverAddress)}`,
		`serverPort = ${String(settings.serverPort)}`,
		"auth.method = \"token\"",
		`auth.token = ${tomlString(settings.token)}`,
		"transport.tls.enable = true",
		"",
		"[[proxies]]",
		`name = ${tomlString(validateFrpProxyName(proxyName))}`
	];
	if (isFrpSelfSignedIngress(settings)) return [
		...header,
		"type = \"tcp\"",
		"localIP = \"127.0.0.1\"",
		`localPort = ${String(localPort)}`,
		`remotePort = ${String(resolveFrpPublicPort(settings))}`,
		"transport.useEncryption = true",
		"transport.useCompression = true",
		""
	].join("\n");
	const hostnameValue = new URL(settings.publicOrigin).hostname;
	return [
		...header,
		"type = \"http\"",
		"localIP = \"127.0.0.1\"",
		`localPort = ${String(localPort)}`,
		`customDomains = [${tomlString(hostnameValue)}]`,
		"transport.useEncryption = true",
		"transport.useCompression = true",
		""
	].join("\n");
}
/**
* Build a complete self-signed attach {@link FrpSettings} from the minimal
* Apple-edition input. The result round-trips through {@link parseFrpSettings}
* unchanged, so the existing strict store keeps rejecting anything malformed.
*/
function buildSimpleFrpSettings(input) {
	const serverAddress = validateFrpServerAddress(input.serverAddress);
	const serverPort = validateFrpServerPort(input.serverPort);
	const token = validateFrpToken(input.token);
	const remotePort = input.remotePort === "" || input.remotePort === void 0 || input.remotePort === null ? void 0 : validateFrpPublicPort(input.remotePort);
	return Object.freeze({
		version: 1,
		serverAddress,
		serverPort,
		token,
		publicOrigin: `https://${serverAddress}`,
		mode: "attach",
		entryTls: "self-signed",
		...remotePort === void 0 ? {} : { publicPort: remotePort }
	});
}
/** Build the matching restricted frps and Caddy templates for one VPS. */
function createFrpServerTemplate(settings) {
	return createRestrictedFrpServerTemplate(settings.serverPort, settings.token, settings.publicOrigin, {
		vhostHttpPort: resolveFrpVhostHttpPort(settings),
		entryTls: resolveFrpEntryTls(settings)
	});
}
/** Owns private FRP settings and generation-specific frpc configuration. */
var FrpConfigStore = class {
	ownedRoot;
	stateRoot;
	settingsFile;
	runtimeConfigFile;
	/**
	* Proxy name every generated frpc.toml registers.
	*
	* Injected by the composing plugin ({@link frpProxyName}) so one frps can
	* serve several DSH installations; the legacy fixed name stays the default
	* for direct constructions in tests and for the exported API.
	*/
	proxyName;
	settingsValue;
	errorCode;
	constructor(stateDirectory, proxyName = FRP_DEFAULT_PROXY_NAME, ownedRoot = stateDirectory) {
		this.ownedRoot = ownedRoot;
		if (!isAbsolute(stateDirectory)) throw new Error("frp config state directory must be absolute");
		this.stateRoot = resolve(stateDirectory);
		this.settingsFile = join(this.stateRoot, "settings.json");
		this.runtimeConfigFile = join(this.stateRoot, "frpc.toml");
		this.proxyName = validateFrpProxyName(proxyName);
	}
	/** Load private settings while rejecting links, oversized files, and unknown fields. */
	async initialize() {
		this.settingsValue = void 0;
		this.errorCode = void 0;
		try {
			await assertManagedParents(this.ownedRoot, this.settingsFile, "frp");
		} catch (_error) {
			this.errorCode = "frp_config_invalid";
			return;
		}
		let entry;
		try {
			entry = await lstat(this.settingsFile);
		} catch (error) {
			if (error.code === "ENOENT") return;
			throw error;
		}
		if (!entry.isFile() || entry.isSymbolicLink() || entry.size > MAX_SETTINGS_BYTES$1) {
			this.errorCode = "frp_config_invalid";
			return;
		}
		await restrictPrivateFile(this.settingsFile);
		try {
			this.settingsValue = parseFrpSettings(JSON.parse(await readFile(this.settingsFile, "utf8")));
			this.errorCode = void 0;
		} catch {
			this.settingsValue = void 0;
			this.errorCode = "frp_config_invalid";
		}
	}
	/**
	* Return configuration metadata without exposing the FRP token.
	*
	* The optional keys appear only when the saved configuration departs from the
	* upstream defaults, so the pre-existing field set is unchanged for every
	* legacy configuration.
	*/
	status() {
		const settings = this.settingsValue;
		const mode = settings === void 0 ? void 0 : resolveFrpMode(settings);
		const entryTls = settings === void 0 ? void 0 : resolveFrpEntryTls(settings);
		return Object.freeze({
			configured: settings !== void 0,
			...settings === void 0 ? {} : {
				serverAddress: settings.serverAddress,
				serverPort: settings.serverPort,
				publicOrigin: settings.publicOrigin
			},
			vhostHttpPort: settings === void 0 ? FRP_VHOST_HTTP_PORT : resolveFrpVhostHttpPort(settings),
			storagePath: this.stateRoot,
			proxyName: this.proxyName,
			...this.errorCode === void 0 ? {} : { errorCode: this.errorCode },
			...mode === void 0 || mode === "deploy" ? {} : { mode },
			...entryTls === void 0 || entryTls === "public-ip-cert" ? {} : { entryTls },
			...settings?.publicPort === void 0 ? {} : { publicPort: settings.publicPort }
		});
	}
	/** Return private settings only to the provider lifecycle. */
	settings() {
		return this.settingsValue;
	}
	/** Atomically replace private FRP settings. */
	async configure(value) {
		const settings = parseFrpSettings(value);
		await writeManagedPrivateFile(this.ownedRoot, this.settingsFile, `${JSON.stringify(settings)}\n`, "frp");
		await removeManagedTree(this.ownedRoot, this.runtimeConfigFile, "frp");
		this.settingsValue = settings;
		this.errorCode = void 0;
		return this.status();
	}
	/** Materialize the private generation-specific frpc configuration. */
	async writeRuntimeConfig(localPort) {
		const settings = this.settingsValue;
		if (settings === void 0) throw new Error("frp_config_missing");
		await writeManagedPrivateFile(this.ownedRoot, this.runtimeConfigFile, createFrpcToml(settings, localPort, this.proxyName), "frp");
		return this.runtimeConfigFile;
	}
	/** Remove only configuration files owned by the FRP provider. */
	async purge() {
		await removeManagedPaths(this.ownedRoot, [this.settingsFile, this.runtimeConfigFile], "frp");
		this.settingsValue = void 0;
		this.errorCode = void 0;
		return this.status();
	}
};
//#endregion
//#region src/frp-attach.ts
/** Default proof path used to confirm the public entry answered from this computer. */
const FRP_ATTACH_DISCOVERY_PATH = "/mobile-access/discovery";
/** Declaration printed above the VPS half of an attach template. */
const FRP_ATTACH_VPS_DECLARATION = "# 本模板不安装、不改动、不重启你的 frps；只新增 Caddy 片段与证书。frps 侧需你自行确认 vhostHTTPPort=<N> 与 proxyBindAddr=\"127.0.0.1\"。";
/** Declaration printed above the local half of an attach template. */
const FRP_ATTACH_LOCAL_DECLARATION = "# 本机只写入 frpc.toml 并启动 frpc：不安装、不改动本机 frps，也不改动 DSH 自身配置。";
/** Declaration for the self-signed passthrough, which keeps its CA on this computer. */
const FRP_ATTACH_SELF_SIGNED_DECLARATION = "# 自签穿透档不使用 Caddy 或公开证书：frps 只做 TCP 透传，由本机 DSH 网关终止 TLS；服务端证书会在运行时续签，CA 到期需重新配对。";
/**
* One-line notice printed above the masked frpc.toml preview.
*
* It states both facts a reader cannot verify from the text itself: the real
* file is written with 0600 permissions, and an unmasked copy would survive in
* the system clipboard.
*/
function frpAttachTokenMaskNotice(configFile) {
	return `# 预览已打码：真正的 frpc.toml 已由插件以 0600 权限写入 ${configFile}；明文 token 不打码会随复制进入系统剪贴板，故此处只显示占位符。`;
}
/** One-line notice printed above an explicitly revealed frpc.toml preview. */
const FRP_ATTACH_TOKEN_REVEAL_NOTICE = "# 明文 token 已按你的显式操作显示：复制后即进入系统剪贴板并长期留存，请勿粘贴到公开位置。";
/** Matches the single `auth.token` assignment of a generated frpc.toml. */
const FRPC_TOKEN_ASSIGNMENT = /^auth\.token\s*=\s*"(?:[^"\\]|\\.)*"/mu;
/**
* Replace the `auth.token` value of a rendered frpc.toml with a fixed placeholder.
*
* Only the preview and clipboard paths call this: the file written to disk keeps
* the real token, because frpc has to read it. The mapping never fails open — a
* token line that cannot be masked raises instead of leaking the secret.
*/
function redactFrpcTomlToken(frpcToml) {
	if (!/(^|\n)auth\.token/u.test(frpcToml)) return frpcToml;
	const masked = frpcToml.replace(FRPC_TOKEN_ASSIGNMENT, `auth.token = "***"`);
	if (!masked.includes(`auth.token = "***"`)) throw new Error("frp_token_mask_failed");
	return masked;
}
/**
* The frpc.toml exactly as the panel displays or copies it.
*
* `options.revealToken` is the only way to obtain the plaintext variant; the
* default is the masked text. `createFrpcToml` itself is untouched, so the file
* the provider writes stays byte-for-byte identical to the upstream output.
*/
function createFrpAttachFrpcToml(settings, options = {}) {
	const frpcToml = createFrpcToml(settings, attachLocalPort(options), options.proxyName ?? "dsh-mobile");
	return options.revealToken === true ? frpcToml : redactFrpcTomlToken(frpcToml);
}
const DEFAULT_ATTACH_CONFIG_FILE = "<DSH Mobile 私有目录>/remote/frp/config/frpc.toml";
function attachConfigFile(options) {
	const file = options.configFile;
	if (file === void 0 || file === "") return DEFAULT_ATTACH_CONFIG_FILE;
	return file;
}
function attachLocalPort(options) {
	const fallback = () => {
		for (;;) {
			const port = 39e3 + Math.floor(Math.random() * 21e3);
			if (port !== 3080 && port !== 6666 && port !== 3444 && port !== 33080) return port;
		}
	};
	const port = options.localPort ?? fallback();
	if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error("frp_local_port_invalid");
	return port;
}
/**
* Reject every attach request that could not be carried out safely before any
* artefact is produced. Attach never installs frps, so it must know the user's
* real vhost port (unless the self-signed passthrough removes the vhost entirely).
*/
function validateAttachSettings(settings, options = {}) {
	if (resolveFrpMode(settings) !== "attach") throw new Error("frp_settings_invalid");
	if (isFrpSelfSignedIngress(settings)) {
		if (settings.mode !== "attach") throw new Error("frp_entry_tls_invalid");
		resolveFrpPublicPort(settings);
		return;
	}
	const vhostHttpPort = options.vhostHttpPort ?? settings.vhostHttpPort;
	if (vhostHttpPort === void 0) throw new Error("frp_attach_mode_requires_vhost_port");
	if (!Number.isSafeInteger(vhostHttpPort) || vhostHttpPort < 1 || vhostHttpPort > 65535) throw new Error("frp_settings_invalid");
}
/** Strip the leading `# ` of a guide block so it can be pasted as runnable shell. */
function guideCommands(guide) {
	return guide.split("\n").map((line) => line.replace(/^#\s?/u, "").trimEnd()).filter((line) => line !== "");
}
/**
* Derive every VPS-side value once so the copied runbook and the panel plan can
* never drift apart.
*/
function frpAttachVpsParts(settings, options = {}) {
	validateAttachSettings(settings, options);
	const publicHost = new URL(settings.publicOrigin).hostname;
	if (isFrpSelfSignedIngress(settings)) return Object.freeze({
		publicHost,
		selfSigned: true,
		publicPort: resolveFrpPublicPort(settings),
		snippet: "",
		certGuide: Object.freeze([])
	});
	const vhostHttpPort = options.vhostHttpPort ?? resolveFrpVhostHttpPort(settings);
	const certDir = options.certDir;
	const site = createCaddySite(publicHost, {
		vhostHttpPort,
		...certDir === void 0 ? {} : { certDir }
	});
	return Object.freeze({
		publicHost,
		selfSigned: false,
		vhostHttpPort,
		snippet: `${FRP_CADDY_SNIPPET_MARKER}\n${site.trimEnd()}\n`,
		certGuide: Object.freeze(isIP(publicHost) === 4 ? guideCommands(manualIpCertificateGuide(publicHost)) : [])
	});
}
/**
* Build the attach artefact for an existing frps.
*
* The result is deliberately split in two: the VPS half contains only what the
* user's own server needs (Caddy snippet + import + certificate guidance, or a
* single firewall rule for the self-signed passthrough), and the local half
* contains the generated frpc.toml plus its `frpc verify` self-check. Neither
* half installs, rewrites, or restarts the user's frps.
*/
function createFrpAttachTemplateParts(settings, options = {}) {
	const parts = frpAttachVpsParts(settings, options);
	const configFile = attachConfigFile(options);
	const revealed = options.revealToken === true;
	const frpcToml = createFrpAttachFrpcToml(settings, options);
	const local = [
		"# ---- (b) 本机侧（在这台电脑上执行）----",
		FRP_ATTACH_LOCAL_DECLARATION,
		revealed ? FRP_ATTACH_TOKEN_REVEAL_NOTICE : frpAttachTokenMaskNotice(configFile),
		`# frpc.toml 全文（插件同样会以 0600 权限写入 ${configFile}）`,
		frpcToml.trimEnd(),
		"",
		"# 启动前自检：",
		`frpc verify -c "${configFile}"`,
		""
	].join("\n");
	if (parts.selfSigned) {
		const publicPort = parts.publicPort ?? resolveFrpPublicPort(settings);
		const vps = [
			"# ---- (a) VPS 侧（在你的服务器上执行，共 3 项）----",
			FRP_ATTACH_SELF_SIGNED_DECLARATION,
			"#",
			"# 1) 放行公网入口端口（就是这台电脑网关的 HTTPS 入口，TCP 透传不解密）：",
			`ufw allow ${String(publicPort)}/tcp`,
			`ufw status | grep ${String(publicPort)}`,
			"# 若使用 firewalld / 云厂商安全组，请放行同样的 TCP 端口。",
			"# 前提：现有 frps 的 TCP 代理已监听公网地址；若 proxyBindAddr=127.0.0.1，放行防火墙仍无法从公网访问。",
			"# 插件不会修改你现有的 frps；不满足此前提时请改选受信任证书入口。",
			"#",
			"# 2) 确认你既有的 frps 已就绪（无需修改它的配置）：",
			"systemctl is-active frps || true",
			`ss -lnt | grep -E ':(${String(settings.serverPort)}|${String(publicPort)})\\b' || true`,
			"#",
			"# 3) frpc 启动后，用 -k 检查连通性；此命令不验证身份，App 配对后会固定网关 CA：",
			`curl -k -sS -o /dev/null -w '%{http_code}\\n' https://${parts.publicHost}:${String(publicPort)}${FRP_ATTACH_DISCOVERY_PATH}`,
			"# 期望输出 200。",
			""
		].join("\n");
		return Object.freeze({
			mode: "attach",
			vps,
			local,
			text: `${vps}${local}`
		});
	}
	const vps = [
		"# ---- (a) VPS 侧（在你的服务器上执行）----",
		FRP_ATTACH_VPS_DECLARATION,
		"#",
		`# 1) 保存 Caddy 片段到 ${FRP_CADDY_SNIPPET_PATH}（只新增这一个文件）：`,
		`cat > ${FRP_CADDY_SNIPPET_PATH} <<'DSH_MOBILE_CADDY_SNIPPET'`,
		parts.snippet.trimEnd(),
		"DSH_MOBILE_CADDY_SNIPPET",
		"#",
		"# 2) 确认 Caddyfile 顶部含下面这一行（全局块必须在前；没有则加到文件最上方）：",
		`#   ${FRP_CADDY_IMPORT_LINE}`,
		"caddy validate --config /etc/caddy/Caddyfile && systemctl reload caddy",
		"#",
		...parts.certGuide.length === 0 ? ["# 3) 域名 HTTPS：确认 DNS 指向 VPS，开放 80/443；Caddy 会自动申请和续期证书。"] : [
			"# 3) 公网 IP 的 HTTPS 证书（Caddy 不能为 IP 自动签发，故用 certbot 签发）：",
			...parts.certGuide.map((line) => `#   ${line}`),
			"#",
			"# 4) 确认证书续期任务，并在续期后将新证书安装到 Caddy：",
			"systemctl list-timers certbot.timer --all || true"
		],
		"#",
		"# 端到端验证（公网入口为 443，与 frps 的 vhost 端口无关）：",
		`curl -sS -o /dev/null -w '%{http_code}\\n' https://${parts.publicHost}${FRP_ATTACH_DISCOVERY_PATH}`,
		"# 期望输出 200。",
		""
	].join("\n");
	return Object.freeze({
		mode: "attach",
		vps,
		local,
		text: `${vps}${local}`
	});
}
/** Combined attach artefact, ready for the clipboard. */
function createFrpAttachTemplate(settings, options = {}) {
	return createFrpAttachTemplateParts(settings, options).text;
}
//#endregion
//#region src/frp-attach-plan.ts
const DEFAULT_PLAN_CONFIG_FILE = "<DSH Mobile 私有目录>/remote/frp/config/frpc.toml";
/**
* Pick a local loopback port for frpc automatically: random in 39000–59999 and
* never colliding with any legacy DSH Mobile port (3080/6666/3444/33080), so
* coexisting plugin instances always stay clear of each other.
*/
function randomLocalPort(reserved) {
	for (;;) {
		const port = 39e3 + Math.floor(Math.random() * 21e3);
		if (!reserved.includes(port)) return port;
	}
}
function planConfigFile(options) {
	const file = options.configFile;
	return file === void 0 || file === "" ? DEFAULT_PLAN_CONFIG_FILE : file;
}
/**
* Build the copy-only attach plan. It performs no network access, no SSH, and no
* filesystem write: the caller renders or copies the steps and the local frpc
* configuration is written by the ordinary provider lifecycle.
*/
function createFrpAttachPlan(settings, options = {}) {
	const parts = frpAttachVpsParts(settings, options);
	const configFile = planConfigFile(options);
	const localPort = options.localPort ?? randomLocalPort(FRP_RESERVED_PORTS);
	const frpcToml = createFrpAttachFrpcToml(settings, {
		...options,
		localPort
	});
	const tokenMasked = options.revealToken !== true;
	const verifyCommand = `frpc verify -c "${configFile}"`;
	const commonWarnings = ["本机探测 ≠ 公网验证：请在外部（手机流量或另一台机器）再执行一次 VPS 侧清单里的 curl 验证。", "插件不会安装、不会改动、不会重启你既有的 frps，也不会改动 Caddyfile 里的其他内容。"];
	if (isFrpSelfSignedIngress(settings)) {
		const publicPort = parts.publicPort ?? 0;
		const publicHost = parts.publicHost;
		return Object.freeze({
			mode: "attach",
			entryTls: resolveFrpEntryTls(settings),
			publicPort,
			local: Object.freeze({
				frpcToml,
				tokenMasked,
				verifyCommand,
				configFile,
				declaration: FRP_ATTACH_LOCAL_DECLARATION
			}),
			vps: Object.freeze([
				Object.freeze({
					id: "open-public-port",
					title: "frpAttachStepOpenPort",
					label: `放行公网入口端口 ${String(publicPort)}/tcp`,
					commands: Object.freeze([`ufw allow ${String(publicPort)}/tcp`, `ufw status | grep ${String(publicPort)}`]),
					optional: false,
					verifyHint: `ufw status 中应出现 ${String(publicPort)}/tcp ALLOW；云厂商安全组也需放行同一 TCP 端口。`
				}),
				Object.freeze({
					id: "verify-frps",
					title: "frpAttachStepVerifyFrps",
					label: "确认既有 frps 已就绪（不改动它的配置）",
					commands: Object.freeze(["systemctl is-active frps || true", `ss -lnt | grep -E ':(${String(settings.serverPort)}|${String(publicPort)})\\b' || true`]),
					optional: false,
					verifyHint: `frps 控制端口 ${String(settings.serverPort)} 应监听；入口 ${String(publicPort)} 的 Local Address 不应是 127.0.0.1。若仅回环监听，防火墙放行也无法公网访问。`
				}),
				Object.freeze({
					id: "verify-entry",
					title: "frpAttachStepVerifyEntry",
					label: "frpc 启动后端到端验证（自签证书需 -k）",
					commands: Object.freeze([`curl -k -sS -o /dev/null -w '%{http_code}\\n' https://${publicHost}:${String(publicPort)}${FRP_ATTACH_DISCOVERY_PATH}`]),
					optional: false,
					verifyHint: "期望输出 200；curl -k 仅验证连通性，不验证服务器身份；App 配对后会固定网关 CA。返回 000 时检查端口与转发。"
				})
			]),
			warnings: Object.freeze([
				...commonWarnings,
				FRP_ATTACH_SELF_SIGNED_DECLARATION,
				"现有 frps 的 TCP 代理必须已监听公网地址；若 proxyBindAddr=127.0.0.1，单靠开放防火墙端口无法连通，请改选公网证书 + Caddy 模式。插件不会修改你的 frps。",
				"手机浏览器访问自签入口会提示证书不受信任 —— 请用 App 扫码配对；App 已固定网关 CA，不需要公开证书。",
				"切勿把网关 listenHost 改成 0.0.0.0：公网入口由 frps 的 TCP 代理提供，网关只监听 127.0.0.1。"
			])
		});
	}
	const vhostHttpPort = parts.vhostHttpPort ?? 0;
	const publicHost = parts.publicHost;
	const certGuide = parts.certGuide;
	const certificateSteps = certGuide.length === 0 ? [] : [Object.freeze({
		id: "issue-ip-cert",
		title: "frpAttachStepIssueCert",
		label: "为公网 IP 签发受信任证书（certbot）",
		commands: Object.freeze([...certGuide]),
		optional: false,
		verifyHint: `证书应落到 /etc/letsencrypt/live/${publicHost}/ 并安装到 Caddy 证书目录。`
	}), Object.freeze({
		id: "enable-cert-timer",
		title: "frpAttachStepCertTimer",
		label: "确认 certbot 续期定时器并更新 Caddy 证书文件",
		commands: Object.freeze(["systemctl list-timers certbot.timer --all || true"]),
		optional: false,
		verifyHint: "公网 IP 证书有效期较短；续期后还须将新证书安装到 Caddy 并重载。"
	})];
	return Object.freeze({
		mode: "attach",
		entryTls: resolveFrpEntryTls(settings),
		vhostHttpPort,
		local: Object.freeze({
			frpcToml,
			tokenMasked,
			verifyCommand,
			configFile,
			declaration: FRP_ATTACH_LOCAL_DECLARATION
		}),
		vps: Object.freeze([
			Object.freeze({
				id: "write-snippet",
				title: "frpAttachStepWriteSnippet",
				label: `新增 Caddy 片段 ${FRP_CADDY_SNIPPET_PATH}`,
				commands: Object.freeze([
					`cat > ${FRP_CADDY_SNIPPET_PATH} <<'DSH_MOBILE_CADDY_SNIPPET'`,
					parts.snippet.trimEnd(),
					"DSH_MOBILE_CADDY_SNIPPET"
				]),
				optional: false,
				verifyHint: `片段内容里的反代目标是 127.0.0.1:${String(vhostHttpPort)}，即你 frps 的 vhostHTTPPort。`
			}),
			Object.freeze({
				id: "add-import",
				title: "frpAttachStepAddImport",
				label: "在 Caddyfile 顶部加入 import 行并重载",
				commands: Object.freeze([`# 确认 /etc/caddy/Caddyfile 顶部包含：${FRP_CADDY_IMPORT_LINE}`, "caddy validate --config /etc/caddy/Caddyfile && systemctl reload caddy"]),
				optional: false,
				verifyHint: "caddy validate 通过且 reload 无报错；Caddyfile 中你自己原有的站点内容保持不变。"
			}),
			...certificateSteps,
			Object.freeze({
				id: "verify-https",
				title: "frpAttachStepVerifyHttps",
				label: "端到端验证公网 HTTPS 入口",
				commands: Object.freeze([`curl -sS -o /dev/null -w '%{http_code}\\n' https://${publicHost}${FRP_ATTACH_DISCOVERY_PATH}`]),
				optional: true,
				verifyHint: certGuide.length === 0 ? "期望输出 200；证书错误时检查 DNS、80/443 端口和 Caddy 日志。" : "期望输出 200；证书错误时检查 certbot 证书是否安装并重载 Caddy。"
			})
		]),
		warnings: Object.freeze([
			...commonWarnings,
			FRP_ATTACH_VPS_DECLARATION,
			`你 frps 的明文 vhost 必须只监听 127.0.0.1（proxyBindAddr）且 vhostHTTPPort=${String(vhostHttpPort)}；插件启动前会探测该端口，若公网可达将直接拒绝启动。`
		])
	});
}
//#endregion
//#region src/cert-renewal.ts
/** Days left below which the entry certificate is reported as expiring. */
const CERT_EXPIRING_DAYS = 2;
const DAY_MS = 864e5;
/** Evaluate one `notAfter` timestamp against the current clock. */
function evaluateCertificateLifetime(notAfter, now = Date.now()) {
	if (!Number.isFinite(notAfter) || !Number.isFinite(now)) return Object.freeze({
		state: "unknown",
		errorCode: "frp_attach_cert_unknown"
	});
	const daysRemaining = Math.floor((notAfter - now) / DAY_MS);
	if (notAfter <= now) return Object.freeze({
		state: "expired",
		notAfter,
		daysRemaining
	});
	if (daysRemaining <= 2) return Object.freeze({
		state: "expiring",
		notAfter,
		daysRemaining
	});
	return Object.freeze({
		state: "ok",
		notAfter,
		daysRemaining
	});
}
function statusFromCertificate(certificate, now) {
	const lifetime = evaluateCertificateLifetime(Date.parse(certificate.validTo), now);
	return Object.freeze({
		...lifetime,
		subject: certificate.subject,
		issuer: certificate.issuer
	});
}
/**
* Read one PEM certificate from disk and report only its lifetime.
*
* A missing or unreadable file yields `unknown` with the stable
* `frp_attach_cert_unknown` code so the panel can explain how to re-issue it.
*/
async function readCertificateRenewal(file, now = Date.now()) {
	try {
		return statusFromCertificate(new X509Certificate(await readFile(file)), now);
	} catch {
		return Object.freeze({
			state: "unknown",
			errorCode: "frp_attach_cert_unknown"
		});
	}
}
/**
* Ask a live TLS endpoint for its leaf certificate and report its lifetime.
*
* Verification is intentionally skipped: this is a read-only lifetime probe for
* an endpoint whose trust anchor is already pinned elsewhere, and a self-signed
* leaf is the expected answer for the passthrough entry.
*/
async function probeOriginCertificate(host, port, timeoutMs = 5e3) {
	if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return Object.freeze({
		state: "unknown",
		errorCode: "frp_attach_cert_unknown"
	});
	return new Promise((resolveProbe) => {
		let finished = false;
		const socket = connect$1({
			host,
			port,
			rejectUnauthorized: false,
			servername: void 0
		});
		const finish = (status) => {
			if (finished) return;
			finished = true;
			clearTimeout(timer);
			socket.destroy();
			resolveProbe(status);
		};
		const timer = setTimeout(() => {
			finish(Object.freeze({
				state: "unknown",
				errorCode: "frp_attach_cert_unknown"
			}));
		}, timeoutMs);
		timer.unref();
		socket.once("secureConnect", () => {
			const certificate = socket.getPeerX509Certificate();
			finish(certificate === void 0 ? Object.freeze({
				state: "unknown",
				errorCode: "frp_attach_cert_unknown"
			}) : statusFromCertificate(certificate, Date.now()));
		});
		socket.once("error", () => {
			finish(Object.freeze({
				state: "unknown",
				errorCode: "frp_attach_cert_unknown"
			}));
		});
		socket.once("close", () => {
			finish(Object.freeze({
				state: "unknown",
				errorCode: "frp_attach_cert_unknown"
			}));
		});
	});
}
//#endregion
//#region src/managed-setup.ts
const VIRTUAL_INTERFACE_MARKERS = [
	"bridge",
	"docker",
	"hyper-v",
	"mihomo",
	"radmin",
	"tailscale",
	"tap",
	"tun",
	"utun",
	"vbox",
	"veth",
	"virtual",
	"vmware",
	"vpn",
	"vethernet",
	"wsl",
	"zerotier"
];
/** Route inspection is advisory; never let a system command hold setup open indefinitely. */
const ROUTE_COMMAND_TIMEOUT_MS = 5e3;
function requiredString(value, name) {
	if (typeof value !== "string" || value.length === 0) throw new Error(`${name} must be a non-empty string`);
	return value;
}
/** Validate the durable managed setup before it controls network and filesystem operations. */
function parseManagedSetup(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("mobile setup file must be an object");
	const record = value;
	if (record.version !== 2 || Reflect.ownKeys(record).some((key) => typeof key !== "string" || ![
		"version",
		"networkInterface",
		"listenPort",
		"upstreamOrigin",
		"tls",
		"extraAllowedCidrs"
	].includes(key))) throw new Error("mobile setup file has an unsupported format");
	if (!Number.isSafeInteger(record.listenPort) || record.listenPort < 1024 || record.listenPort > 65535) throw new Error("mobile setup listenPort must be from 1024 through 65535");
	if (typeof record.tls !== "object" || record.tls === null || Array.isArray(record.tls)) throw new Error("mobile setup tls must be an object");
	const tls = record.tls;
	if (tls.mode !== "managed" || Reflect.ownKeys(tls).some((key) => typeof key !== "string" || ![
		"mode",
		"caCertFile",
		"caKeyFile",
		"certFile",
		"keyFile"
	].includes(key))) throw new Error("mobile setup tls has an unsupported format");
	return Object.freeze({
		version: 2,
		networkInterface: requiredString(record.networkInterface, "mobile setup networkInterface"),
		listenPort: record.listenPort,
		upstreamOrigin: requiredString(record.upstreamOrigin, "mobile setup upstreamOrigin"),
		...record.extraAllowedCidrs === void 0 ? {} : { extraAllowedCidrs: parseAdditionalTrustedNetworks(record.extraAllowedCidrs) },
		tls: Object.freeze({
			mode: "managed",
			caCertFile: requiredString(tls.caCertFile, "mobile setup tls.caCertFile"),
			caKeyFile: requiredString(tls.caKeyFile, "mobile setup tls.caKeyFile"),
			certFile: requiredString(tls.certFile, "mobile setup tls.certFile"),
			keyFile: requiredString(tls.keyFile, "mobile setup tls.keyFile")
		})
	});
}
/** Validate explicitly trusted networks without adding implicit VPN or private ranges.
* @param value - CIDR strings submitted by the computer administrator.
* @returns Deduplicated validated CIDRs in input order.
*/
function parseAdditionalTrustedNetworks(value) {
	if (!Array.isArray(value)) throw new Error("extraAllowedCidrs must be an array of CIDR strings");
	const sources = value.map((entry) => {
		if (typeof entry !== "string" || entry.trim() === "") throw new Error("extraAllowedCidrs must be an array of CIDR strings");
		return entry.trim();
	});
	const entries = [];
	const seen = /* @__PURE__ */ new Set();
	for (const cidr of sources) {
		const parsed = parseCidr(cidr);
		const key = `${parsed.bits}:${parsed.network}:${parsed.prefix}`;
		if (seen.has(key)) continue;
		seen.add(key);
		entries.push(cidr);
	}
	return Object.freeze(entries);
}
/** Save extra trusted networks without replacing the interface or pairing identity.
* @param setupFile - Existing managed setup file.
* @param values - Explicitly selected additional networks.
* @returns The saved managed setup.
*/
async function saveManagedTrustedNetworks(setupFile, values) {
	const extraAllowedCidrs = parseAdditionalTrustedNetworks(values);
	const setup = parseManagedSetup(JSON.parse(await readFile(setupFile, "utf8")));
	const next = Object.freeze({
		...setup,
		extraAllowedCidrs
	});
	await atomicWrite(setupFile, `${JSON.stringify(next, null, 2)}\n`);
	await restrictPrivateFile(setupFile);
	return next;
}
function privateIpv4(value) {
	const parts = value.split(".").map(Number);
	return parts.length === 4 && parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255) && (parts[0] === 10 || parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31 || parts[0] === 192 && parts[1] === 168);
}
function networkCidr(address, cidr) {
	const prefix = Number(cidr.slice(cidr.lastIndexOf("/") + 1));
	const network = (address.split(".").reduce((total, part) => (total << 8 | Number(part)) >>> 0, 0) & (prefix === 0 ? 0 : 4294967295 << 32 - prefix >>> 0)) >>> 0;
	return `${[
		24,
		16,
		8,
		0
	].map((shift) => network >>> shift & 255).join(".")}/${String(prefix)}`;
}
/** List current private IPv4 candidates with their interface identity. */
function availableLanNetworks(table = networkInterfaces()) {
	const candidates = Object.entries(table).flatMap(([name, entries]) => (entries ?? []).filter((entry) => entry.family === "IPv4" && !entry.internal && privateIpv4(entry.address) && entry.cidr !== null).map((entry) => ({
		name,
		address: entry.address,
		cidr: networkCidr(entry.address, entry.cidr)
	})));
	return [...new Map(candidates.map((entry) => [`${entry.name}\0${entry.address}`, entry])).values()];
}
function likelyVirtualInterface(name) {
	const normalized = name.toLowerCase().replaceAll(/[^a-z0-9]+/gu, " ");
	return VIRTUAL_INTERFACE_MARKERS.some((marker) => normalized.includes(marker.replaceAll("-", " "))) || /^(?:br|wg)\d*\b/u.test(normalized);
}
async function runRouteCommand(file, args) {
	return (await execFileText(file, [...args], {
		encoding: "utf8",
		timeout: ROUTE_COMMAND_TIMEOUT_MS
	})).stdout;
}
function uniqueLines(output) {
	return [...new Set(output.split(/\r?\n/gu).map((line) => line.trim()).filter(Boolean))];
}
/** Return operating-system default-route interfaces in routing preference order. */
async function preferredLanInterfaceNames(platform = process.platform, run = runRouteCommand) {
	try {
		if (platform === "win32") return uniqueLines(await run("powershell.exe", [
			"-NoProfile",
			"-NonInteractive",
			"-Command",
			[
				"$routes = Get-NetRoute -AddressFamily IPv4 -DestinationPrefix '0.0.0.0/0' -ErrorAction Stop",
				"$ranked = $routes | Where-Object { $_.State -eq 'Alive' -and $_.NextHop -ne '0.0.0.0' } | ForEach-Object {",
				"  $route = $_",
				"  $adapter = Get-NetAdapter -InterfaceIndex $route.InterfaceIndex -ErrorAction SilentlyContinue",
				"  $ip = Get-NetIPInterface -AddressFamily IPv4 -InterfaceIndex $route.InterfaceIndex -ErrorAction SilentlyContinue",
				"  if ($adapter -and $ip -and $adapter.Status -eq 'Up' -and $adapter.HardwareInterface -eq $true -and $adapter.Virtual -ne $true) {",
				"    [pscustomobject]@{ Name = $route.InterfaceAlias; Metric = [int]$route.RouteMetric + [int]$ip.InterfaceMetric }",
				"  }",
				"}",
				"$ranked | Sort-Object Metric | Select-Object -ExpandProperty Name -Unique"
			].join("; ")
		]));
		if (platform === "linux") {
			const routes = uniqueLines(await run("ip", [
				"-o",
				"-4",
				"route",
				"show",
				"default"
			])).map((line) => ({
				name: /(?:^|\s)dev\s+(\S+)/u.exec(line)?.[1],
				metric: Number(/(?:^|\s)metric\s+(\d+)/u.exec(line)?.[1] ?? 0)
			})).filter((route) => route.name !== void 0 && !likelyVirtualInterface(route.name)).sort((left, right) => left.metric - right.metric);
			return [...new Set(routes.map((route) => route.name))];
		}
		if (platform === "darwin") {
			const name = /^\s*interface:\s*(\S+)\s*$/mu.exec(await run("route", [
				"-n",
				"get",
				"default"
			]))?.[1];
			return name === void 0 || likelyVirtualInterface(name) ? [] : [name];
		}
	} catch {}
	return [];
}
/** Select an active LAN, optionally by address or by a previously saved interface name. */
function selectLanNetwork(requestedAddress, requestedInterface, table, preferredInterfaces = []) {
	const candidates = availableLanNetworks(table);
	if (requestedAddress !== void 0) {
		const match = candidates.find((candidate) => candidate.address === requestedAddress);
		if (match === void 0) throw new Error(`--address ${requestedAddress} is not an active private LAN address`);
		return match;
	}
	if (requestedInterface !== void 0) {
		const matches = candidates.filter((candidate) => candidate.name === requestedInterface);
		if (matches.length === 1) return matches[0];
		if (matches.length === 0) throw new Error(`saved LAN interface ${JSON.stringify(requestedInterface)} is not connected`);
		throw new Error(`saved LAN interface ${JSON.stringify(requestedInterface)} has more than one private IPv4 address`);
	}
	if (candidates.length === 1) return candidates[0];
	if (candidates.length === 0) throw new Error("no active private LAN address was found; connect to Wi-Fi or Ethernet");
	for (const name of preferredInterfaces) {
		const matches = candidates.filter((candidate) => candidate.name === name);
		if (matches.length === 1) return matches[0];
	}
	const physicalCandidates = candidates.filter((candidate) => !likelyVirtualInterface(candidate.name));
	if (physicalCandidates.length === 1) return physicalCandidates[0];
	throw new Error(`more than one LAN address is active; rerun with --address and one of: ${candidates.map((entry) => `${entry.name}=${entry.address}`).join(", ")}`);
}
/**
* True when the failure came from LAN selection (the configured network is
* gone, nothing is up, or several are) rather than from config/TLS code.
* Callers use it to degrade (warn + stay down) instead of failing boot.
* Pinned to the selectLanNetwork message contract — keep in sync.
*/
function isNetworkSelectionError(error) {
	const message = error instanceof Error ? error.message : String(error ?? "");
	return message.includes("is not connected") || message.includes("no active private LAN address was found") || message.includes("more than one LAN address is active") || message.includes("has more than one private IPv4 address") || message.includes("is not an active private LAN address");
}
function assertMatchingCa(certPem, keyPem) {
	const certificate = new X509Certificate(certPem);
	if (!certificate.ca || certificate.subject !== certificate.issuer || !certificate.verify(certificate.publicKey)) throw new Error("managed TLS CA must be a self-signed CA certificate");
	const privatePublic = createPublicKey(createPrivateKey(keyPem)).export({
		format: "der",
		type: "spki"
	});
	const certificatePublic = certificate.publicKey.export({
		format: "der",
		type: "spki"
	});
	if (!privatePublic.equals(certificatePublic)) throw new Error("managed TLS CA certificate and key do not match");
	if (Date.parse(certificate.validFrom) > Date.now() || Date.parse(certificate.validTo) <= Date.now()) throw new Error("managed TLS CA certificate is not currently valid");
	return certificate;
}
/** Read an existing managed CA without ever generating a replacement identity. */
async function readManagedCa(setup) {
	const [certPem, keyPem] = await Promise.all([readFile(setup.caCertFile, "utf8"), readFile(setup.caKeyFile, "utf8")]);
	return assertMatchingCa(certPem, keyPem);
}
async function stagePrivateFile(file, contents) {
	const directory = dirname(file);
	await mkdir(directory, {
		recursive: true,
		mode: 448
	});
	const temporary = join(directory, `.${basename(file)}.${randomBytes(12).toString("hex")}.tmp`);
	try {
		await writeFile(temporary, "", {
			mode: 384,
			flag: "wx"
		});
		await restrictPrivateFile(temporary);
		await writeFile(temporary, contents);
		return temporary;
	} catch (error) {
		await rm(temporary, { force: true });
		throw error;
	}
}
async function atomicWrite(file, contents) {
	const temporary = await stagePrivateFile(file, contents);
	try {
		await rename(temporary, file);
		await restrictPrivateFile(file);
	} finally {
		await rm(temporary, { force: true });
	}
}
const certificatePublications = /* @__PURE__ */ new Map();
/** Stage both files before promotion and retain a private rollback copy until the pair is installed. */
async function installServerCertificatePair(output, cert, key) {
	const identity = `${output.certFile}\0${output.keyFile}`;
	const publication = (certificatePublications.get(identity) ?? Promise.resolve()).catch(() => void 0).then(async () => {
		const files = [output.certFile, output.keyFile];
		const contents = [cert, key];
		const staged = [];
		const backups = [];
		let promoted = 0;
		let restored = true;
		const failures = [];
		try {
			for (let index = 0; index < files.length; index += 1) {
				const file = files[index];
				staged.push(await stagePrivateFile(file, contents[index]));
				let old;
				try {
					const metadata = await lstat(file);
					if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error("managed TLS output is not a regular file");
					old = await readFile(file);
				} catch (error) {
					if (error.code !== "ENOENT") throw error;
				}
				backups.push(old === void 0 ? void 0 : await stagePrivateFile(file, old));
			}
			for (let index = 0; index < files.length; index += 1) {
				await rename(staged[index], files[index]);
				promoted += 1;
			}
		} catch (error) {
			failures.push(error);
			for (let index = promoted - 1; index >= 0; index -= 1) try {
				const backup = backups[index];
				if (backup === void 0) await rm(files[index], { force: true });
				else await rename(backup, files[index]);
			} catch (restoreError) {
				restored = false;
				failures.push(restoreError);
			}
		} finally {
			const cleanup = await Promise.allSettled(staged.map((file) => rm(file, { force: true })));
			for (const result of cleanup) if (result.status === "rejected") failures.push(result.reason);
			if (restored) {
				const backupCleanup = await Promise.allSettled(backups.filter((file) => file !== void 0).map((file) => rm(file, { force: true })));
				for (const result of backupCleanup) if (result.status === "rejected") failures.push(result.reason);
			}
		}
		if (failures.length > 1) throw new AggregateError(failures, "managed TLS certificate replacement, rollback or cleanup failed");
		if (failures.length === 1) throw failures[0];
	});
	certificatePublications.set(identity, publication);
	try {
		await publication;
	} finally {
		if (certificatePublications.get(identity) === publication) certificatePublications.delete(identity);
	}
}
/** Create a long-lived CA or migrate the legacy self-signed server certificate as that CA. */
async function ensureManagedCa(setup, legacy) {
	let certPem;
	let keyPem;
	try {
		[certPem, keyPem] = await Promise.all([readFile(setup.caCertFile, "utf8"), readFile(setup.caKeyFile, "utf8")]);
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
		let migrated = false;
		if (legacy !== void 0) try {
			[certPem, keyPem] = await Promise.all([readFile(legacy.certFile, "utf8"), readFile(legacy.keyFile, "utf8")]);
			assertMatchingCa(certPem, keyPem);
			migrated = true;
		} catch (legacyError) {
			if (legacyError.code !== "ENOENT") throw legacyError;
		}
		if (!migrated) {
			const now = /* @__PURE__ */ new Date();
			const notAfter = new Date(now);
			notAfter.setFullYear(notAfter.getFullYear() + 5);
			const generated = await generate([{
				name: "commonName",
				value: "DeepSeek Harness Mobile CA"
			}], {
				keyType: "ec",
				curve: "P-256",
				algorithm: "sha256",
				notBeforeDate: /* @__PURE__ */ new Date(now.getTime() - 3e5),
				notAfterDate: notAfter,
				extensions: [{
					name: "basicConstraints",
					cA: true,
					critical: true
				}, {
					name: "keyUsage",
					digitalSignature: true,
					keyCertSign: true,
					cRLSign: true,
					critical: true
				}]
			});
			certPem = generated.cert;
			keyPem = generated.private;
		}
		if (certPem === void 0 || keyPem === void 0) throw new Error("managed TLS CA creation did not produce key material");
		await Promise.all([atomicWrite(setup.caCertFile, certPem), atomicWrite(setup.caKeyFile, keyPem)]);
	}
	if (certPem === void 0 || keyPem === void 0) throw new Error("managed TLS CA creation did not produce key material");
	await Promise.all([restrictPrivateFile(setup.caCertFile), restrictPrivateFile(setup.caKeyFile)]);
	return assertMatchingCa(certPem, keyPem);
}
function subjectAltNames(target) {
	const names = [];
	for (const ip of target.ipAddresses ?? []) names.push({
		type: 7,
		ip
	});
	for (const dns of target.dnsNames ?? []) names.push({
		type: 2,
		value: dns
	});
	if (names.length === 0) throw new Error("managed TLS leaf needs at least one server name");
	return names;
}
/**
* Sign one server leaf with an existing self-signed CA and install it privately.
*
* Both the LAN listener and the self-signed FRP ingress use this one path, so a
* certificate can never be produced by two divergent code paths. IP entries are
* required for console addresses (`type: 7`), DNS entries (`type: 2`) cover named
* hosts; the Android client accepts either through its pinned CA.
*/
async function issueServerCertificate(authority, target, output, lifetimeDays = 397) {
	const altNames = subjectAltNames(target);
	await Promise.all([restrictPrivateFile(authority.caCertFile), restrictPrivateFile(authority.caKeyFile)]);
	const [caCert, caKey] = await Promise.all([readFile(authority.caCertFile, "utf8"), readFile(authority.caKeyFile, "utf8")]);
	assertMatchingCa(caCert, caKey);
	const now = /* @__PURE__ */ new Date();
	const notAfter = new Date(now);
	notAfter.setDate(notAfter.getDate() + lifetimeDays);
	const server = await generate([{
		name: "commonName",
		value: target.commonName
	}], {
		keyType: "ec",
		curve: "P-256",
		algorithm: "sha256",
		notBeforeDate: /* @__PURE__ */ new Date(now.getTime() - 3e5),
		notAfterDate: notAfter,
		ca: {
			cert: caCert,
			key: caKey
		},
		extensions: [
			{
				name: "basicConstraints",
				cA: false,
				critical: true
			},
			{
				name: "keyUsage",
				digitalSignature: true,
				critical: true
			},
			{
				name: "extKeyUsage",
				serverAuth: true
			},
			{
				name: "subjectAltName",
				altNames
			}
		]
	});
	await installServerCertificatePair(output, server.cert, server.private);
}
/**
* True when the installed leaf is still a valid certificate for this CA and
* every address the managed listener serves.
*
* The old implementation re-signed a fresh leaf on every boot. That silently
* rotated the public key and broke every already-paired phone's leaf pin, which
* surfaced as "TLS connects, then every console request fails". A leaf only
* needs replacing when it is missing, expired, signed by a different CA, or no
* longer covers the current LAN address.
*/
async function installedServerCertificateReusable(setup, address) {
	try {
		const [certPem, keyPem, caPem] = await Promise.all([
			readFile(setup.tls.certFile, "utf8"),
			readFile(setup.tls.keyFile, "utf8"),
			readFile(setup.tls.caCertFile, "utf8")
		]);
		const [cert, ca] = [new X509Certificate(certPem), new X509Certificate(caPem)];
		const now = Date.now();
		if (Date.parse(cert.validFrom) > now + 6e4) return false;
		if (Date.parse(cert.validTo) <= now + 12096e5) return false;
		if (cert.ca || !cert.checkIssued(ca) || !cert.verify(ca.publicKey)) return false;
		if (cert.checkIP(address) === void 0 || cert.checkIP("127.0.0.1") === void 0) return false;
		if (cert.checkHost("localhost") === void 0) return false;
		const certPublic = cert.publicKey.export({
			format: "der",
			type: "spki"
		});
		const keyPublic = createPublicKey(createPrivateKey(keyPem)).export({
			format: "der",
			type: "spki"
		});
		return certPublic.equals(keyPublic);
	} catch {
		return false;
	}
}
/** Ensure a server leaf exists for the interface's current address, reusing a valid one. */
async function refreshManagedServerCertificate(setup, address) {
	if (await installedServerCertificateReusable(setup, address)) return;
	await issueServerCertificate({
		caCertFile: setup.tls.caCertFile,
		caKeyFile: setup.tls.caKeyFile
	}, {
		commonName: "DeepSeek Harness Mobile",
		ipAddresses: [address, "127.0.0.1"],
		dnsNames: ["localhost"]
	}, {
		certFile: setup.tls.certFile,
		keyFile: setup.tls.keyFile
	});
}
/** Resolve the saved interface to the ordinary gateway config consumed by the Host plugin. */
async function materializeManagedSetup(setup, table) {
	const network = selectLanNetwork(void 0, setup.networkInterface, table);
	await refreshManagedServerCertificate(setup, network.address);
	const ca = new X509Certificate(await readFile(setup.tls.caCertFile, "utf8"));
	return {
		publicAuthorities: [`${network.address}:${String(setup.listenPort)}`, `127.0.0.1:${String(setup.listenPort)}`],
		listenHost: "0.0.0.0",
		listenPort: setup.listenPort,
		allowedCidrs: parseAdditionalTrustedNetworks([
			"127.0.0.0/8",
			network.cidr,
			...setup.extraAllowedCidrs ?? []
		]),
		instanceId: ca.fingerprint256.replaceAll(":", "").toLowerCase(),
		pairingCaFile: setup.tls.caCertFile,
		tls: {
			mode: "provided",
			certFile: setup.tls.certFile,
			keyFile: setup.tls.keyFile
		}
	};
}
//#endregion
//#region src/frp-ingress.ts
/** Private ingress directory, always a sibling of the remote device file. */
function frpIngressPaths(stateFile) {
	const directory = join(dirname(stateFile), "ingress");
	return Object.freeze({
		directory,
		caCertFile: join(directory, "ca.pem"),
		caKeyFile: join(directory, "ca-key.pem"),
		certFile: join(directory, "server.pem"),
		keyFile: join(directory, "server-key.pem"),
		statusFile: join(dirname(stateFile), "ingress-identity.json")
	});
}
async function regularFileExists(file) {
	try {
		const entry = await lstat(file);
		if (!entry.isFile() || entry.isSymbolicLink()) throw new Error("frp_ingress_file_invalid");
		return true;
	} catch (error) {
		if (error.code === "ENOENT") return false;
		throw error;
	}
}
async function readIngressIdentity(file) {
	if (!await regularFileExists(file)) return void 0;
	try {
		const parsed = JSON.parse(await readFile(file, "utf8"));
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("invalid identity");
		const record = parsed;
		if (record.version !== 1 || typeof record.caFingerprint !== "string" || !/^[a-f0-9]{64}$/u.test(record.caFingerprint)) throw new Error("invalid identity");
		return record.caFingerprint;
	} catch (error) {
		throw new Error("frp_ingress_ca_invalid", { cause: error });
	}
}
async function writeIngressIdentity(file, fingerprint, ownedRoot) {
	await writeManagedPrivateFile(ownedRoot, file, `${JSON.stringify({
		version: 1,
		caFingerprint: fingerprint
	})}\n`, "frp_ingress");
}
function coversPublicIp(certificate, address) {
	return (certificate.subjectAltName ?? "").split(",").some((entry) => entry.trim() === `IP Address:${address}`);
}
/**
* Materialize the CA and leaf the gateway terminates TLS with.
*
* The CA remains stable for paired phones; an expired CA must be re-paired, not
* replaced silently. The leaf is re-signed when expiring or no longer valid for
* the public IPv4, and the running gateway reloads it after a renewal check.
*/
async function ensureFrpIngressCertificate(settings, stateFile, now = Date.now(), expectedCaFingerprint, ownedRoot = dirname(stateFile)) {
	if (resolveFrpMode(settings) !== "attach" || !isFrpSelfSignedIngress(settings)) throw new Error("frp_entry_tls_invalid");
	const paths = frpIngressPaths(stateFile);
	await assertManagedParents(ownedRoot, paths.statusFile, "frp_ingress");
	await assertManagedParents(ownedRoot, paths.caCertFile, "frp_ingress");
	try {
		const directory = await lstat(paths.directory);
		if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error("frp_ingress_directory_invalid");
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
	const previousFingerprint = await readIngressIdentity(paths.statusFile);
	const [caCertExists, caKeyExists, leafCertExists, leafKeyExists] = await Promise.all([
		regularFileExists(paths.caCertFile),
		regularFileExists(paths.caKeyFile),
		regularFileExists(paths.certFile),
		regularFileExists(paths.keyFile)
	]);
	if (caCertExists !== caKeyExists || !caCertExists && (previousFingerprint !== void 0 || leafCertExists || leafKeyExists)) throw new Error("frp_ingress_ca_invalid");
	if (caCertExists && (await readCertificateRenewal(paths.caCertFile, now)).state === "expired") throw new Error("frp_ingress_ca_expired");
	if (previousFingerprint === void 0) {
		await ensureManagedDirectory(ownedRoot, dirname(paths.statusFile), "frp_ingress");
		try {
			await writeFile(paths.statusFile, "{\"version\":1,\"pending\":true}\n", {
				flag: "wx",
				mode: 384
			});
			await restrictPrivateFile(paths.statusFile);
		} catch (error) {
			throw new Error("frp_ingress_ca_invalid", { cause: error });
		}
	}
	const caFiles = {
		mode: "managed",
		caCertFile: paths.caCertFile,
		caKeyFile: paths.caKeyFile,
		certFile: paths.certFile,
		keyFile: paths.keyFile
	};
	let ca;
	try {
		await assertManagedParents(ownedRoot, paths.caCertFile, "frp_ingress");
		ca = expectedCaFingerprint === void 0 ? await ensureManagedCa(caFiles) : await readManagedCa(caFiles);
	} catch (error) {
		throw new Error("frp_ingress_ca_invalid", { cause: error });
	}
	const caFingerprint = ca.fingerprint256.replaceAll(":", "").toLowerCase();
	if (previousFingerprint !== void 0 && caFingerprint !== previousFingerprint) throw new Error("frp_ingress_ca_changed");
	if (expectedCaFingerprint !== void 0 && caFingerprint !== expectedCaFingerprint) throw new Error("frp_ingress_ca_changed");
	if (previousFingerprint === void 0) await writeIngressIdentity(paths.statusFile, caFingerprint, ownedRoot);
	const publicHost = new URL(settings.publicOrigin).hostname;
	let leaf;
	let matchingKey = false;
	try {
		leaf = new X509Certificate(await readFile(paths.certFile));
		if (leafKeyExists) matchingKey = leaf.checkPrivateKey(createPrivateKey(await readFile(paths.keyFile)));
	} catch (_error) {}
	if (!(leaf !== void 0 && matchingKey && Date.parse(leaf.validFrom) <= now && Date.parse(leaf.validTo) > now + 864e5 && coversPublicIp(leaf, publicHost) && leaf.verify(ca.publicKey))) {
		await assertManagedParents(ownedRoot, paths.certFile, "frp_ingress");
		await issueServerCertificate({
			caCertFile: paths.caCertFile,
			caKeyFile: paths.caKeyFile
		}, {
			commonName: "DSH Mobile FRP ingress",
			ipAddresses: [publicHost]
		}, {
			certFile: paths.certFile,
			keyFile: paths.keyFile
		});
		leaf = new X509Certificate(await readFile(paths.certFile));
	}
	const signed = leaf ?? (() => {
		throw new Error("frp_attach_cert_unknown");
	})();
	return Object.freeze({
		paths,
		ca,
		leaf: signed,
		caFingerprint,
		status: await readCertificateRenewal(paths.certFile, now)
	});
}
/**
* Build the read-only self-check payload shown in the desktop panel.
*
* No secret ever leaves this function: the CA is reported by fingerprint only,
* and the token is never read.
*/
async function frpIngressSelfCheck(settings, stateFile, ownedRoot = dirname(stateFile)) {
	const paths = frpIngressPaths(stateFile);
	const base = {
		mode: resolveFrpMode(settings),
		entryTls: resolveFrpEntryTls(settings),
		vhostHttpPort: resolveFrpVhostHttpPort(settings),
		publicPort: resolveFrpPublicPort(settings),
		publicOrigin: settings.publicOrigin,
		entryOrigin: frpEntryOrigin(settings),
		serverAddress: settings.serverAddress,
		serverPort: settings.serverPort,
		inbound: {
			listenHost: "127.0.0.1",
			allowedCidrs: Object.freeze(["127.0.0.0/8"])
		}
	};
	if (!isFrpSelfSignedIngress(settings)) return Object.freeze(base);
	await assertManagedParents(ownedRoot, paths.caCertFile, "frp_ingress");
	await assertManagedParents(ownedRoot, paths.certFile, "frp_ingress");
	let caFingerprint;
	try {
		caFingerprint = new X509Certificate(await readFile(paths.caCertFile)).fingerprint256.replaceAll(":", "").toLowerCase();
	} catch {
		caFingerprint = void 0;
	}
	return Object.freeze({
		...base,
		...caFingerprint === void 0 ? {} : { caFingerprint },
		certificate: await readCertificateRenewal(paths.certFile),
		caCertificate: await readCertificateRenewal(paths.caCertFile)
	});
}
/** Remove only the five files owned by the local self-signed FRP entry. */
async function purgeFrpIngressCertificates(stateFile, ownedRoot = dirname(stateFile)) {
	const paths = frpIngressPaths(stateFile);
	await assertManagedParents(ownedRoot, paths.statusFile, "frp_ingress");
	await assertManagedParents(ownedRoot, paths.directory, "frp_ingress");
	try {
		const marker = await lstat(paths.statusFile);
		if (!marker.isFile() && !marker.isSymbolicLink()) throw new Error("frp_ingress_file_invalid");
		await unlink(paths.statusFile);
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
	let directory;
	try {
		directory = await lstat(paths.directory);
	} catch (error) {
		if (error.code === "ENOENT") return;
		throw error;
	}
	if (directory.isSymbolicLink()) {
		await unlink(paths.directory);
		return;
	}
	if (!directory.isDirectory()) throw new Error("frp_ingress_directory_invalid");
	for (const file of [
		paths.caCertFile,
		paths.caKeyFile,
		paths.certFile,
		paths.keyFile
	]) {
		await assertManagedParents(ownedRoot, file, "frp_ingress");
		let entry;
		try {
			entry = await lstat(file);
		} catch (error) {
			if (error.code === "ENOENT") continue;
			throw error;
		}
		if (!entry.isFile() && !entry.isSymbolicLink()) throw new Error("frp_ingress_file_invalid");
		await unlink(file);
	}
	try {
		await assertManagedParents(ownedRoot, paths.directory, "frp_ingress");
		await rmdir(paths.directory);
	} catch (error) {
		if (error.code === "ENOENT") return;
		throw error;
	}
}
//#endregion
//#region src/remote.ts
const REMOTE_PROVIDERS = Object.freeze([
	"tailscale",
	"cpolar",
	"cloudflared",
	"frp",
	"origin"
]);
function aggregateErrors(errors, message) {
	if (errors.length === 0) return void 0;
	if (errors.length === 1 && errors[0] instanceof Error) return errors[0];
	return new AggregateError(errors, message);
}
/**
* Prepare each inactive provider's disabled state and settle every write before reporting a failure.
* @param selected - Provider whose startup must still read its durable preference.
* @param stores - The same stores supplied to the corresponding provider controllers.
* @returns Fresh disabled states for this initialization only; no permission-success cache is retained.
*/
async function prepareDisabledRemoteProviders(selected, stores) {
	const results = await Promise.allSettled(REMOTE_PROVIDERS.filter((provider) => provider !== selected).map(async (provider) => [provider, await stores[provider].disableIfPresent()]));
	const failure = aggregateErrors(results.filter((result) => result.status === "rejected").map((result) => result.reason), "remote provider control preparation failed");
	if (failure !== void 0) throw failure;
	return new Map(results.flatMap((result) => result.status === "fulfilled" ? [result.value] : []));
}
/** Settle independent remote cleanup work before reporting any collected failure. */
async function settleRemoteResources(steps, message = "remote resource cleanup failed") {
	const failure = aggregateErrors((await Promise.allSettled(steps.map(async (step) => step()))).filter((result) => result.status === "rejected").map((result) => result.reason), message);
	if (failure !== void 0) throw failure;
}
/**
* Serialize all provider mutations and preserve the single-provider invariant.
* Operations read the selected controller only after reaching the front of the queue.
*/
var RemoteProviderCoordinator = class {
	controllers;
	store;
	selectedValue;
	queue = Promise.resolve();
	closing = false;
	closeTask;
	constructor(selected, controllers, store) {
		this.controllers = controllers;
		this.store = store;
		this.selectedValue = selected;
	}
	/** Return the durable provider currently selected by the desktop UI. */
	get selected() {
		return this.selectedValue;
	}
	/** Return the controller selected when this method is called. */
	controller() {
		return this.controllers[this.selectedValue];
	}
	/** Run a provider-owned mutation after all earlier provider work settles. */
	mutate(operation) {
		return this.enqueue(() => operation(this.controller()));
	}
	/** Apply one operation only while its intended provider remains selected.
	* @param provider - Provider the caller explicitly chose.
	* @param operation - Configuration and activation performed in the same queue item.
	* @returns The operation result, or a rejection when another selection won the queue.
	*/
	mutateSelected(provider, operation) {
		return this.enqueue(async () => {
			if (provider !== this.selectedValue) throw new Error("remote_provider_changed");
			return operation(this.controller());
		});
	}
	/** Disable the previous provider, persist the new selection, and retain rollback on write failure. */
	select(provider) {
		return this.enqueue(async () => {
			if (provider === this.selectedValue) return;
			const previous = this.controllers[this.selectedValue];
			const restore = previous.status().enabled;
			if (restore) await previous.setEnabled(false);
			try {
				await this.store.save({
					version: 1,
					provider
				});
				this.selectedValue = provider;
			} catch (error) {
				if (restore) try {
					await previous.setEnabled(true);
				} catch (restoreError) {
					throw new AggregateError([error, restoreError], "remote provider selection rollback failed");
				}
				throw error;
			}
		});
	}
	/** Stop admitting mutations and wait for accepted work before callers release provider resources. */
	close() {
		this.closing = true;
		this.closeTask ??= this.queue;
		return this.closeTask;
	}
	enqueue(operation) {
		if (this.closing) return Promise.reject(/* @__PURE__ */ new Error("remote_provider_closed"));
		const run = () => this.closing ? Promise.reject(/* @__PURE__ */ new Error("remote_provider_closed")) : this.runAndEnforce(operation);
		const task = this.queue.then(run, run);
		this.queue = task.then(() => void 0, () => void 0);
		return task;
	}
	async runAndEnforce(operation) {
		let value;
		let operationError;
		try {
			value = await operation();
		} catch (error) {
			operationError = error;
		}
		const results = await Promise.allSettled(REMOTE_PROVIDERS.filter((provider) => provider !== this.selectedValue).map((provider) => this.controllers[provider].setEnabled(false)));
		const failure = aggregateErrors([...operationError === void 0 ? [] : [operationError], ...results.filter((result) => result.status === "rejected").map((result) => result.reason)], "remote provider operation failed");
		if (failure !== void 0) throw failure;
		return value;
	}
};
/** Stop an owned provider process and do not report completion before its close event. */
async function terminateRemoteProcess(child, gracefulTimeoutMs = 1500, forcedTimeoutMs = 1500) {
	if (child.exitCode !== null || child.signalCode !== null) return;
	await new Promise((resolveClose, rejectClose) => {
		let gracefulTimer;
		let forcedTimer;
		let settled = false;
		const finish = (error) => {
			if (settled) return;
			settled = true;
			if (gracefulTimer !== void 0) clearTimeout(gracefulTimer);
			if (forcedTimer !== void 0) clearTimeout(forcedTimer);
			child.off("close", onClose);
			if (error === void 0) resolveClose();
			else rejectClose(error);
		};
		const onClose = () => {
			finish();
		};
		child.once("close", onClose);
		try {
			child.kill("SIGTERM");
		} catch (error) {
			finish(error instanceof Error ? error : new Error(String(error)));
			return;
		}
		if (settled) return;
		gracefulTimer = setTimeout(() => {
			try {
				if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			} catch (error) {
				finish(error instanceof Error ? error : new Error(String(error)));
				return;
			}
			if (settled) return;
			forcedTimer = setTimeout(() => {
				finish(/* @__PURE__ */ new Error("remote_process_stop_timeout"));
			}, forcedTimeoutMs);
			forcedTimer.unref();
		}, gracefulTimeoutMs);
		gracefulTimer.unref();
	});
}
/** Validate the provider selection loaded across the filesystem boundary. */
function parseRemoteProviderState(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("remote provider state must be an object");
	const record = value;
	if (record.version !== 1 || record.provider !== "tailscale" && record.provider !== "cpolar" && record.provider !== "cloudflared" && record.provider !== "frp" && record.provider !== "origin" || Reflect.ownKeys(record).some((key) => key !== "version" && key !== "provider")) throw new Error("remote provider state has an unsupported format");
	return Object.freeze({
		version: 1,
		provider: record.provider
	});
}
/** Atomic selection store whose absent-file state uses the configured default. */
var JsonRemoteProviderStore = class {
	file;
	defaultProvider;
	constructor(file, defaultProvider) {
		this.file = file;
		this.defaultProvider = defaultProvider;
	}
	async load() {
		let stat;
		try {
			stat = await lstat(this.file);
		} catch (error) {
			if (error.code === "ENOENT") return Object.freeze({
				version: 1,
				provider: this.defaultProvider
			});
			throw error;
		}
		if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) throw new Error("remote provider state must be a regular file no larger than 4 KiB");
		await restrictPrivateFile(this.file);
		let parsed;
		try {
			parsed = JSON.parse(await readFile(this.file, "utf8"));
		} catch (error) {
			throw new Error("remote provider state is not valid JSON", { cause: error });
		}
		return parseRemoteProviderState(parsed);
	}
	async save(state) {
		const validated = parseRemoteProviderState(state);
		const directory = dirname(this.file);
		await mkdir(directory, {
			recursive: true,
			mode: 448
		});
		try {
			const current = await lstat(this.file);
			if (!current.isFile() || current.isSymbolicLink()) throw new Error("remote provider state target must remain a regular file");
		} catch (error) {
			if (error.code !== "ENOENT") throw error;
		}
		const temporary = join(directory, `.${basename(this.file)}.${randomBytes(12).toString("hex")}.tmp`);
		try {
			await writeFile(temporary, `${JSON.stringify(validated)}\n`, {
				encoding: "utf8",
				flag: "wx",
				mode: 384
			});
			await rename(temporary, this.file);
			await restrictPrivateFile(this.file);
		} catch (error) {
			await rm(temporary, { force: true });
			throw error;
		}
	}
};
/** Resolve the first-run provider without letting environment values bypass validation. */
function configuredRemoteProvider(environment) {
	const value = environment.DSH_MOBILE_REMOTE_PROVIDER ?? "tailscale";
	if (value !== "tailscale" && value !== "cpolar" && value !== "cloudflared" && value !== "frp" && value !== "origin") throw new Error("DSH_MOBILE_REMOTE_PROVIDER must be tailscale, cpolar, cloudflared, frp, or origin");
	return value;
}
//#endregion
//#region src/frp.ts
const START_TIMEOUT_MS$2 = 45e3;
const DISCOVERY_REQUEST_TIMEOUT_MS = 5e3;
const DISCOVERY_RETRY_MS = 1e3;
const MAX_DISCOVERY_BYTES = 16384;
const VHOST_PROBE_TIMEOUT_MS = 1500;
const INGRESS_CERT_CHECK_MS = 432e5;
/** How often a registration-based `ready` re-checks the public entry. */
const ENTRY_VERIFY_MS = 2e4;
/**
* frpc start-failure signatures, most specific first.
*
* frpc reports a refused proxy registration as a warning and keeps running, so
* without this mapping the controller only ever saw a healthy child process and
* an entry port nobody published: the start-up self-check burned its full 45s
* deadline and reported `frp_start_timeout` ("the public endpoint did not become
* ready"), which sent users looking at DNS, Caddy, and firewalls.
*
* The two real conflicts are a proxy name another client of the same frps holds
* and an entry port another proxy already owns. Both are reported directly.
*/
const CLIENT_FAILURE_CODES = Object.freeze([
	[/proxy name \[[^\]]*\] is already in use/iu, "frp_proxy_name_in_use"],
	[/(?:remote )?port (?:\[?[0-9]+\]? )?already (?:used|in use)/iu, "frp_remote_port_in_use"],
	[/start error:/iu, "frp_proxy_start_failed"]
]);
/**
* Stable error code for a chunk of frpc output, or undefined when it reports no
* start failure. Exported for the conflict tests.
*/
function frpcDiagnosisCode(output) {
	return CLIENT_FAILURE_CODES.find(([pattern]) => pattern.test(output))?.[1];
}
/**
* frpc output that proves frps accepted this installation's proxy.
*
* Both supported frpc generations are covered: 0.5x logs
* `start proxy success` once, older builds print
* `start proxy success: [name]`. The proxy registration is the actual
* intranet→internet channel; everything after it (the public HTTPS probe) can
* only describe reachability from *this* machine.
*/
const PROXY_REGISTERED_PATTERNS = Object.freeze([/start proxy success/iu, /proxy started successfully/iu]);
/** True when a frpc output chunk confirms the proxy is registered on frps. */
function frpcProxyRegistered(output) {
	return PROXY_REGISTERED_PATTERNS.some((pattern) => pattern.test(output));
}
function publicStatus$3(status) {
	return Object.freeze({
		enabled: status.enabled,
		state: status.state,
		...status.origin === void 0 ? {} : { origin: status.origin },
		...status.errorCode === void 0 ? {} : { errorCode: status.errorCode },
		...status.verified === void 0 ? {} : { verified: status.verified }
	});
}
async function defaultVerifyConfig(executable, configFile) {
	await new Promise((resolveRun, reject) => {
		execFile(executable, [
			"verify",
			"-c",
			configFile
		], {
			windowsHide: true,
			timeout: 3e4,
			maxBuffer: 65536
		}, (error) => {
			if (error === null) resolveRun();
			else reject(error);
		});
	});
}
function defaultLaunchClient(executable, configFile) {
	return spawn(executable, ["-c", configFile], {
		shell: false,
		stdio: [
			"pipe",
			"pipe",
			"pipe"
		],
		windowsHide: true
	});
}
async function defaultProbeVhostExposure(serverAddress, port) {
	return new Promise((resolveProbe) => {
		const socket = connect({
			host: serverAddress,
			port
		});
		let finished = false;
		let received = "";
		const finish = (exposed) => {
			if (finished) return;
			finished = true;
			clearTimeout(timer);
			socket.destroy();
			resolveProbe(exposed);
		};
		const timer = setTimeout(() => {
			finish(false);
		}, VHOST_PROBE_TIMEOUT_MS);
		timer.unref();
		socket.once("connect", () => {
			socket.write("GET /dsh-mobile-exposure-probe HTTP/1.1\r\nHost: invalid.example\r\nConnection: close\r\n\r\n");
		});
		socket.on("data", (chunk) => {
			received = `${received}${chunk.toString("latin1")}`.slice(0, 32);
			if (/^HTTP\/1\.[01] [1-5][0-9]{2}/u.test(received)) finish(true);
		});
		socket.once("close", () => {
			finish(false);
		});
		socket.once("error", () => {
			finish(false);
		});
	});
}
async function boundedResponseBytes(response) {
	if (response.body === null) throw new Error("frp_discovery_invalid");
	const declaredLength = Number(response.headers.get("content-length"));
	if (Number.isFinite(declaredLength) && declaredLength > MAX_DISCOVERY_BYTES) throw new Error("frp_discovery_invalid");
	const reader = response.body.getReader();
	const chunks = [];
	let received = 0;
	while (true) {
		const result = await reader.read();
		if (result.done) break;
		received += result.value.byteLength;
		if (received > MAX_DISCOVERY_BYTES) {
			await reader.cancel();
			throw new Error("frp_discovery_invalid");
		}
		chunks.push(result.value);
	}
	const bytes = new Uint8Array(received);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
}
/** Web view over an HTTPS response so the byte cap applies to both paths alike. */
function discoveryResponse(message) {
	const headers = new Headers();
	const declaredLength = message.headers["content-length"];
	if (declaredLength !== void 0) headers.set("content-length", declaredLength);
	return new Response(Readable.toWeb(message), {
		status: message.statusCode ?? 200,
		headers
	});
}
/**
* Perform one discovery request against the public entry.
*
* `node:https` carries this request instead of the global `fetch` for a single
* reason: only here can the trust anchor be stated. The self-signed entry
* presents a leaf the plugin's own ingress CA signed, so the default chain
* always fails there (`UNABLE_TO_VERIFY_LEAF_SIGNATURE`) even though the
* transport itself is healthy. The anchor is *added* to the trust store — never
* `rejectUnauthorized: false` — so the peer must still prove its identity, and
* the verified name stays the host of the origin, which is the name the app
* dials as well (Node matches IP literals against `IP Address:` SANs).
*
* A non-200 answer resolves `undefined` for retry; discovery requires a body.
* transport, TLS, and timeout failures reject so the caller keeps retrying.
* The request stays cancellable until the bounded response body has completed.
*/
function requestDiscovery(target, signal) {
	if (signal.aborted) return Promise.reject(/* @__PURE__ */ new Error("frp_discovery_aborted"));
	const url = new URL(`${target.origin}/mobile-access/discovery`);
	if (url.protocol !== "https:" || url.hostname === "") return Promise.reject(/* @__PURE__ */ new Error("frp_discovery_invalid"));
	return new Promise((resolveRequest, rejectRequest) => {
		let settled = false;
		let request;
		const release = () => {
			clearTimeout(timeout);
			signal.removeEventListener("abort", onAbort);
		};
		const fail = (error) => {
			if (settled) return;
			settled = true;
			release();
			request?.destroy();
			rejectRequest(error);
		};
		const succeed = (value) => {
			if (settled) return;
			settled = true;
			release();
			resolveRequest(value);
		};
		const onAbort = () => {
			fail(/* @__PURE__ */ new Error("frp_discovery_aborted"));
		};
		const timeout = setTimeout(() => {
			fail(/* @__PURE__ */ new Error("frp_discovery_timeout"));
		}, DISCOVERY_REQUEST_TIMEOUT_MS);
		timeout.unref();
		signal.addEventListener("abort", onAbort, { once: true });
		request = request$1({
			host: url.hostname,
			port: url.port === "" ? 443 : Number(url.port),
			path: url.pathname,
			method: "GET",
			headers: { accept: "application/json" },
			...target.trustAnchorPem === void 0 ? {} : { ca: target.trustAnchorPem },
			agent: false
		}, (message) => {
			if ((message.statusCode ?? 0) !== 200) {
				succeed(void 0);
				message.destroy();
				return;
			}
			boundedResponseBytes(discoveryResponse(message)).then(succeed, fail);
		});
		request.once("error", (error) => {
			fail(error instanceof Error ? error : /* @__PURE__ */ new Error("frp_discovery_request_failed"));
		});
		request.end();
	});
}
/**
* Read the public discovery advertisement and compare it with the expected
* identity.
*
* `frp_discovery_invalid` (malformed body) and `frp_discovery_mismatch` (the
* entry advertises another identity) stay immediate failures; transport, TLS,
* and timeout problems reject so the caller retries until its deadline.
*/
async function defaultProbeDiscovery(target, expectedInstanceId, signal) {
	const bytes = await requestDiscovery(target, signal);
	if (bytes === void 0) return false;
	let value;
	try {
		value = JSON.parse(new TextDecoder().decode(bytes));
	} catch {
		throw new Error("frp_discovery_invalid");
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("frp_discovery_invalid");
	const actual = value.instanceId;
	if (typeof actual !== "string") throw new Error("frp_discovery_invalid");
	if (actual !== expectedInstanceId) throw new Error("frp_discovery_mismatch");
	return true;
}
/** Owns frpc, its generation-specific configuration, and the remote gateway. */
var FrpController = class FrpController {
	options;
	enabled = false;
	initialized = false;
	disposed = false;
	child;
	gatewayValue;
	generation = 0;
	/** Ring buffer of recent frpc stdout/stderr lines for the desktop log panel. */
	logLines = [];
	static LOG_CAPACITY = 200;
	latest = publicStatus$3({
		enabled: false,
		state: "off"
	});
	queue = Promise.resolve();
	startupAbort;
	verificationAbort;
	ingressCertificateTimer;
	/** Restart timer for transient FRP failures (host restart, frps still holding the old proxy). */
	retryTimer;
	retryAttempt = 0;
	static RETRY_DELAYS_SECONDS = [
		2,
		5,
		10,
		20,
		30
	];
	/** Failures that can heal without the user touching settings. */
	static RETRYABLE_CODES = /* @__PURE__ */ new Set([
		"frp_start_timeout",
		"frp_proxy_name_in_use",
		"frp_remote_port_in_use",
		"frp_stopped",
		"frp_exited",
		"frp_vhost_probe_failed"
	]);
	constructor(options) {
		this.options = options;
		if (!isAbsolute(options.executable)) throw new Error("frpc executable path must be absolute");
		if (!/^[a-f0-9]{64}$/u.test(options.instanceId)) throw new Error("FRP instance ID is invalid");
		if (options.ingressCertificateCheckMs !== void 0 && (!Number.isSafeInteger(options.ingressCertificateCheckMs) || options.ingressCertificateCheckMs < 1 || options.ingressCertificateCheckMs > 2147483647)) throw new Error("frp_ingress_check_interval_invalid");
	}
	/** Restore the remembered FRP switch without changing LAN or other providers. */
	async initialize(initialState) {
		const state = initialState ?? await this.options.store.load();
		this.enabled = state.enabled;
		this.initialized = true;
		if (this.enabled) await this.start();
		else this.publish({
			enabled: false,
			state: "off"
		});
	}
	/** Return the active FRP-backed DSH gateway. */
	gateway() {
		return this.gatewayValue;
	}
	/** Return state safe for the desktop control UI. */
	status() {
		return publicStatus$3(this.latest);
	}
	/** Recent frpc output lines (oldest first) for the desktop log panel. */
	logs() {
		return this.logLines;
	}
	pushLog(line) {
		const trimmed = line.trim();
		if (trimmed === "") return;
		const stamp = (/* @__PURE__ */ new Date()).toISOString().slice(11, 19);
		this.logLines.push(`${stamp} ${trimmed}`);
		if (this.logLines.length > FrpController.LOG_CAPACITY) this.logLines = this.logLines.slice(-FrpController.LOG_CAPACITY);
	}
	/** Enable or disable FRP without changing LAN or another provider. */
	async setEnabled(enabled) {
		if (!this.initialized || this.disposed) throw new Error("FRP controller is unavailable");
		await this.enqueue(async () => {
			if (this.enabled === enabled && (enabled === false || this.child !== void 0)) return;
			await this.options.store.save({
				version: 1,
				enabled
			});
			this.enabled = enabled;
			if (!enabled) await this.stop();
			if (enabled) await this.start();
			else this.publish({
				enabled: false,
				state: "off"
			});
		});
		return this.status();
	}
	/** Restart FRP while retaining its private server settings and devices. */
	async reconnect() {
		if (!this.initialized || this.disposed) throw new Error("FRP controller is unavailable");
		await this.enqueue(async () => {
			if (!this.enabled) {
				await this.options.store.save({
					version: 1,
					enabled: true
				});
				this.enabled = true;
			}
			await this.stop();
			await this.start();
		});
		return this.status();
	}
	/** Disable FRP without deleting its explicitly managed component or settings. */
	async reset() {
		if (!this.initialized || this.disposed) throw new Error("FRP controller is unavailable");
		await this.enqueue(async () => {
			await this.options.store.save({
				version: 1,
				enabled: false
			});
			this.enabled = false;
			await this.stop();
			this.publish({
				enabled: false,
				state: "off"
			});
		});
		return this.status();
	}
	/** Stop all FRP resources without changing the remembered switch. */
	async close() {
		if (this.disposed) return;
		this.disposed = true;
		await this.enqueue(() => this.stop());
	}
	enqueue(operation) {
		const task = this.queue.then(operation, operation);
		this.queue = task.then(() => void 0, () => void 0);
		return task;
	}
	publish(status) {
		if (status.state === "ready") {
			this.retryAttempt = 0;
			clearTimeout(this.retryTimer);
			this.retryTimer = void 0;
		}
		this.latest = publicStatus$3(status);
		try {
			this.options.onStatus?.(this.status());
		} catch {}
	}
	/**
	* Keep trying after transient failures.
	*
	* A host restart is the normal case this exists for: frps can still hold the
	* previous proxy name (or a TCP entry port) for a few seconds while the new
	* process starts, and the home network may not be routable yet. Without a
	* retry the channel stayed in `error` until the user toggled remote access,
	* which is exactly the "restart then re-pair" complaint. Configuration and
	* certificate problems are not retried: those need a real fix.
	*/
	scheduleRetry(code) {
		if (this.retryTimer !== void 0 || this.disposed || !this.enabled) return;
		if (!FrpController.RETRYABLE_CODES.has(code)) return;
		if (this.options.autoReconnect?.() === false) return;
		const delays = FrpController.RETRY_DELAYS_SECONDS;
		const delay = delays[Math.min(this.retryAttempt, delays.length - 1)];
		this.retryAttempt += 1;
		const timer = setTimeout(() => {
			this.retryTimer = void 0;
			if (this.disposed || !this.enabled) return;
			this.enqueue(() => this.start());
		}, delay * 1e3);
		timer.unref();
		this.retryTimer = timer;
	}
	async start() {
		const generation = ++this.generation;
		let executableEntry;
		try {
			executableEntry = await lstat(this.options.executable);
		} catch {
			this.publish({
				enabled: true,
				state: "unavailable",
				errorCode: "frp_component_missing"
			});
			return;
		}
		if (!executableEntry.isFile() || executableEntry.isSymbolicLink()) {
			this.publish({
				enabled: true,
				state: "unavailable",
				errorCode: "frp_component_invalid"
			});
			return;
		}
		const settings = this.options.config.settings();
		if (settings === void 0) {
			this.publish({
				enabled: true,
				state: "unavailable",
				errorCode: "frp_config_missing"
			});
			return;
		}
		this.logLines = [];
		this.pushLog(`starting frpc → ${settings.serverAddress}:${String(settings.serverPort)} (proxy ${this.options.config.proxyName})`);
		const entryOrigin = frpEntryOrigin(settings);
		this.publish({
			enabled: true,
			state: "starting",
			origin: entryOrigin
		});
		if (!isFrpSelfSignedIngress(settings)) {
			let exposed;
			try {
				exposed = await (this.options.probeVhostExposure ?? defaultProbeVhostExposure)(settings.serverAddress, resolveFrpVhostHttpPort(settings));
			} catch {
				this.publish({
					enabled: true,
					state: "error",
					origin: entryOrigin,
					errorCode: "frp_vhost_probe_failed"
				});
				return;
			}
			if (exposed) {
				this.publish({
					enabled: true,
					state: "error",
					origin: entryOrigin,
					errorCode: "frp_vhost_publicly_reachable"
				});
				return;
			}
		}
		let gateway;
		try {
			gateway = await this.options.createGateway(settings.publicOrigin, settings);
		} catch (error) {
			const code = error instanceof Error && error.message.startsWith("frp_") ? error.message : "gateway_start_failed";
			this.publish({
				enabled: true,
				state: "error",
				origin: entryOrigin,
				errorCode: code
			});
			return;
		}
		if (generation !== this.generation || !this.enabled) {
			await gateway.close();
			return;
		}
		this.gatewayValue = gateway;
		let configFile;
		try {
			configFile = await this.options.config.writeRuntimeConfig(gateway.address().port);
			await (this.options.verifyConfig ?? defaultVerifyConfig)(this.options.executable, configFile);
		} catch {
			await this.failGeneration(generation, "frp_config_verify_failed");
			return;
		}
		if (generation !== this.generation || !this.enabled) return;
		let child;
		try {
			child = (this.options.launchClient ?? defaultLaunchClient)(this.options.executable, configFile);
		} catch {
			await this.failGeneration(generation, "frp_launch_failed");
			return;
		}
		this.child = child;
		const pending = {
			stdout: "",
			stderr: ""
		};
		let diagnosed = false;
		let registered = false;
		let resolveRegistration;
		const registration = new Promise((resolve) => {
			resolveRegistration = resolve;
		});
		const inspectLine = (line) => {
			this.pushLog(line);
			if (!registered && frpcProxyRegistered(line)) {
				registered = true;
				resolveRegistration?.();
			}
			if (diagnosed) return;
			const code = frpcDiagnosisCode(line);
			if (code === void 0) return;
			diagnosed = true;
			this.enqueue(() => this.failGeneration(generation, code));
		};
		const inspect = (stream, chunk) => {
			if (diagnosed) return;
			const lines = (pending[stream] + String(chunk)).split(/\r\n|\r|\n/u);
			pending[stream] = (lines.pop() ?? "").slice(-8192);
			for (const line of lines) inspectLine(line.slice(-8192));
		};
		child.stdout.on("data", (chunk) => inspect("stdout", chunk));
		child.stderr.on("data", (chunk) => inspect("stderr", chunk));
		child.stdout.resume();
		child.stderr.resume();
		child.once("error", () => {
			this.enqueue(() => this.failGeneration(generation, "frp_launch_failed"));
		});
		child.once("close", (code) => {
			inspectLine(pending.stdout);
			inspectLine(pending.stderr);
			if (generation !== this.generation || this.child !== child) return;
			this.child = void 0;
			if (this.enabled && !diagnosed) this.enqueue(() => this.failGeneration(generation, code === 0 ? "frp_stopped" : "frp_exited"));
		});
		this.publish({
			enabled: true,
			state: "connecting",
			origin: entryOrigin
		});
		let check;
		try {
			check = await this.discoveryCheck(settings);
		} catch (error) {
			const code = error instanceof Error && error.message.startsWith("frp_") ? error.message : "frp_ingress_ca_invalid";
			await this.failGeneration(generation, code);
			return;
		}
		if (generation !== this.generation || !this.enabled) return;
		if (diagnosed) return;
		const controller = new AbortController();
		this.startupAbort = controller;
		this.waitForDiscovery(generation, check, gateway.config.instanceId, settings, gateway, controller.signal, {
			isRegistered: () => registered,
			registration
		});
	}
	/**
	* Derive the self-check target and trust anchor for the effective entry.
	*
	* The public-CA entry is reached on the saved origin itself: Caddy terminates
	* TLS on 443 with a publicly trusted certificate, so the probe must keep the
	* system trust store and the origin URL untouched. The self-signed entry is a
	* raw TCP passthrough on `publicPort` whose leaf chains to the ingress CA the
	* app pins from `pairingCaFile`; probing `publicOrigin` there would knock on
	* 443 — where nothing listens — with a chain the system cannot verify. Both
	* facts used to be implicit, and together they kept the channel out of `ready`
	* until `frp_start_timeout`.
	*/
	async discoveryCheck(settings) {
		if (!isFrpSelfSignedIngress(settings)) return {
			publicOrigin: settings.publicOrigin,
			targetOrigin: settings.publicOrigin
		};
		const targetOrigin = frpEntryOrigin(settings);
		const trustAnchorPem = await this.options.resolveDiscoveryTrustAnchor?.(settings);
		if (this.options.resolveDiscoveryTrustAnchor !== void 0 && trustAnchorPem === void 0) throw new Error("frp_ingress_ca_invalid");
		return Object.freeze({
			publicOrigin: targetOrigin,
			targetOrigin,
			...trustAnchorPem === void 0 ? {} : { trustAnchorPem }
		});
	}
	/**
	* Decide when the channel is usable.
	*
	* Two independent facts can prove it:
	* - frps accepted the proxy (`start proxy success`) — the real intranet→internet
	*   channel exists and the public entry is owned by this installation;
	* - the public entry answered this machine and advertised this gateway.
	*
	* Only the first is required. Proving reachability from the host itself is not
	* possible on many home and small-office networks (NAT hairpin, split-horizon
	* DNS, an ISP that filters the entry port inbound), and blocking `ready` on it
	* used to leave the desktop unable to generate a remote pairing code at all —
	* the remote entry was healthy for phones, broken only for the local probe.
	* The probe keeps running after `ready` and upgrades `verified`, and a
	* definitive identity mismatch still fails the generation: advertising another
	* installation's entry would make every pairing fail.
	*/
	async waitForDiscovery(generation, check, advertisedInstanceId, settings, gateway, signal, registration) {
		const deadline = Date.now() + (this.options.startTimeoutMs ?? START_TIMEOUT_MS$2);
		const probe = this.options.probeDiscovery ?? defaultProbeDiscovery;
		const target = Object.freeze({
			origin: check.targetOrigin,
			...check.trustAnchorPem === void 0 ? {} : { trustAnchorPem: check.trustAnchorPem }
		});
		const becomeReady = async (verified) => {
			await this.enqueue(async () => {
				if (generation !== this.generation || signal.aborted || !this.enabled) return;
				this.startupAbort = void 0;
				this.publish({
					enabled: true,
					state: "ready",
					origin: check.publicOrigin,
					verified
				});
				this.scheduleIngressCertificateCheck(generation, settings, gateway);
			});
			return generation === this.generation && !signal.aborted && this.enabled;
		};
		const startVerifiedCheck = () => {
			const controller = new AbortController();
			this.verificationAbort = controller;
			this.verifyEntry(generation, target, advertisedInstanceId, check.publicOrigin, controller.signal);
		};
		while (!signal.aborted && Date.now() < deadline) {
			if (registration.isRegistered()) {
				if (await becomeReady(false)) startVerifiedCheck();
				return;
			}
			const attempt = probe(target, advertisedInstanceId, signal);
			attempt.catch(() => void 0);
			const outcome = await Promise.race([attempt.then((ready) => ({
				kind: "probe",
				ready
			}), (error) => ({
				kind: "probe-error",
				error
			})), registration.registration.then(() => ({ kind: "registered" }))]);
			if (outcome.kind === "registered") {
				if (await becomeReady(false)) startVerifiedCheck();
				return;
			}
			if (outcome.kind === "probe") {
				if (outcome.ready) {
					await becomeReady(true);
					return;
				}
			} else if (outcome.error instanceof Error && (outcome.error.message === "frp_discovery_mismatch" || outcome.error.message === "frp_discovery_invalid")) {
				await this.enqueue(() => this.failGeneration(generation, outcome.error.message));
				return;
			}
			await new Promise((resolveWait) => {
				let finished = false;
				const finish = () => {
					if (finished) return;
					finished = true;
					clearTimeout(timer);
					signal.removeEventListener("abort", finish);
					resolveWait();
				};
				const timer = setTimeout(finish, this.options.retryIntervalMs ?? DISCOVERY_RETRY_MS);
				timer.unref();
				signal.addEventListener("abort", finish, { once: true });
			});
		}
		if (signal.aborted) return;
		if (registration.isRegistered()) {
			if (await becomeReady(false)) startVerifiedCheck();
			return;
		}
		await this.enqueue(() => this.failGeneration(generation, "frp_start_timeout"));
	}
	/**
	* Keep proving the public entry after a registration-based `ready`.
	*
	* Transport, TLS, and timeout failures are ignored: from the host they are not
	* evidence about the internet. A discovery identity mismatch is evidence, and
	* demotes the generation because pairing through another installation's entry
	* can only end in `identityMismatch` on the phone.
	*/
	async verifyEntry(generation, target, advertisedInstanceId, publicOrigin, signal) {
		const probe = this.options.probeDiscovery ?? defaultProbeDiscovery;
		const interval = this.options.verifyIntervalMs ?? ENTRY_VERIFY_MS;
		let failures = 0;
		let observed = false;
		while (!signal.aborted && generation === this.generation && this.enabled) {
			try {
				if (await probe(target, advertisedInstanceId, signal)) {
					failures = 0;
					if (!observed) {
						observed = true;
						await this.enqueue(async () => {
							if (generation !== this.generation || signal.aborted || !this.enabled) return;
							if (this.latest.state !== "ready") return;
							this.publish({
								enabled: true,
								state: "ready",
								origin: publicOrigin,
								verified: true
							});
						});
					}
				} else failures += 1;
			} catch (error) {
				if (signal.aborted) return;
				if (error instanceof Error && (error.message === "frp_discovery_mismatch" || error.message === "frp_discovery_invalid")) {
					await this.enqueue(() => this.failGeneration(generation, error.message));
					return;
				}
				failures += 1;
			}
			if (failures >= 3) {
				await this.enqueue(async () => {
					if (generation !== this.generation || signal.aborted || !this.enabled) return;
					await this.stop();
					await this.start();
				});
				return;
			}
			await new Promise((resolveWait) => {
				let finished = false;
				const finish = () => {
					if (finished) return;
					finished = true;
					clearTimeout(timer);
					signal.removeEventListener("abort", finish);
					resolveWait();
				};
				const timer = setTimeout(finish, interval);
				timer.unref();
				signal.addEventListener("abort", finish, { once: true });
			});
		}
	}
	scheduleIngressCertificateCheck(generation, settings, gateway) {
		const maintain = this.options.maintainIngressCertificate;
		if (!isFrpSelfSignedIngress(settings) || maintain === void 0) return;
		const timer = setTimeout(() => {
			if (this.ingressCertificateTimer !== timer) return;
			this.ingressCertificateTimer = void 0;
			this.enqueue(async () => {
				if (generation !== this.generation || !this.enabled || this.disposed || this.gatewayValue !== gateway) return;
				try {
					await maintain(settings, gateway);
				} catch (error) {
					const code = error instanceof Error && error.message.startsWith("frp_") ? error.message : "frp_ingress_renewal_failed";
					await this.failGeneration(generation, code);
					return;
				}
				if (generation === this.generation && this.enabled && !this.disposed && this.gatewayValue === gateway) this.scheduleIngressCertificateCheck(generation, settings, gateway);
			}).catch(() => {
				if (generation === this.generation && this.enabled && !this.disposed) this.publish({
					enabled: true,
					state: "error",
					errorCode: "frp_ingress_renewal_failed"
				});
			});
		}, this.options.ingressCertificateCheckMs ?? INGRESS_CERT_CHECK_MS);
		timer.unref();
		this.ingressCertificateTimer = timer;
	}
	async failGeneration(generation, code) {
		if (generation !== this.generation) return;
		await this.stopProcessAndGateway();
		if (!this.enabled) return;
		this.publish({
			enabled: true,
			state: "error",
			errorCode: code
		});
		this.scheduleRetry(code);
	}
	async stop() {
		++this.generation;
		clearTimeout(this.retryTimer);
		this.retryTimer = void 0;
		this.retryAttempt = 0;
		await this.stopProcessAndGateway();
	}
	async stopProcessAndGateway() {
		clearTimeout(this.ingressCertificateTimer);
		this.ingressCertificateTimer = void 0;
		this.startupAbort?.abort();
		this.startupAbort = void 0;
		this.verificationAbort?.abort();
		this.verificationAbort = void 0;
		const child = this.child;
		this.child = void 0;
		const gateway = this.gatewayValue;
		this.gatewayValue = void 0;
		await settleRemoteResources([
			() => child !== void 0 && child.exitCode === null ? terminateRemoteProcess(child) : void 0,
			() => gateway?.close(),
			() => rm(this.options.config.runtimeConfigFile, { force: true })
		], "FRP resource cleanup failed");
	}
};
//#endregion
//#region src/origin-proxy-config.ts
const DEFAULT_ORIGIN_LISTEN_PORT = 3444;
const MAX_SETTINGS_BYTES = 8192;
/**
* Ports a user-space listener can actually hold on every supported platform. Below
* this the bind needs privileges on Linux and macOS and fails with EACCES, which
* surfaces as a generic start failure rather than a rejected choice.
*/
const MIN_ORIGIN_LISTEN_PORT = 1024;
/** The LAN gateway's HTTPS port, held for as long as DSH runs. */
const RESERVED_LAN_GATEWAY_PORT$1 = 6666;
/** DSH's own WebServer port; the plugin cannot function while it is taken. */
const RESERVED_DSH_WEB_PORT = 3080;
const PRIVATE_NETWORKS = [
	"10.0.0.0/8",
	"172.16.0.0/12",
	"192.168.0.0/16"
].map(parseCidr);
const TRUSTED_NETWORKS = [...PRIVATE_NETWORKS, parseCidr("127.0.0.0/8")];
/** Require a public HTTPS origin; custom external ports are supported. */
function validateOriginPublicOrigin(value) {
	if (typeof value !== "string" || value.length > 512 || /[\s\u0000-\u001f\u007f\\@?#]/u.test(value)) throw new Error("origin_public_origin_invalid");
	let url;
	try {
		url = new URL(value);
	} catch {
		throw new Error("origin_public_origin_invalid");
	}
	const host = url.hostname;
	const validHostname = host.length <= 253 && host.includes(".") && host.split(".").every((label) => label.length >= 1 && label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(label)) && ![
		"localhost",
		"local",
		"lan",
		"home",
		"internal",
		"home.arpa"
	].some((suffix) => host === suffix || host.endsWith("." + suffix));
	if (url.protocol !== "https:" || url.pathname !== "/" || url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "" || url.port !== "" && Number(url.port) < 1 || (isIP(host) === 4 ? !isGloballyRoutableIpv4(host) : isIP(host) !== 0 || !validHostname)) throw new Error("origin_public_origin_invalid");
	return url.origin;
}
/** Bind only one explicit loopback or RFC1918 IPv4 interface, never all interfaces. */
function validateOriginListenHost(value) {
	if (typeof value !== "string" || isIP(value) !== 4 || !isLoopbackAddress(value) && !addressAllowed(value, PRIVATE_NETWORKS)) throw new Error("origin_listen_host_invalid");
	return value;
}
function validateOriginListenPort(value) {
	if (!Number.isSafeInteger(value) || Number(value) < MIN_ORIGIN_LISTEN_PORT || Number(value) > 65535) throw new Error("origin_listen_port_invalid");
	if (value === RESERVED_LAN_GATEWAY_PORT$1 || value === RESERVED_DSH_WEB_PORT) throw new Error("origin_listen_port_reserved");
	return Number(value);
}
/** Authorize direct proxy socket peers, not untrusted forwarded client headers. */
function validateOriginAllowedCidrs(value, listenHost) {
	const input = value === void 0 && isLoopbackAddress(listenHost) ? ["127.0.0.0/8"] : value;
	if (!Array.isArray(input) || input.length === 0 || input.length > 16) throw new Error("origin_allowed_cidrs_invalid");
	const cidrs = [];
	for (const entry of input) {
		if (typeof entry !== "string" || entry.length > 64 || isIP(entry.split("/")[0] ?? "") !== 4) throw new Error("origin_allowed_cidrs_invalid");
		try {
			const cidr = parseCidr(entry);
			if (cidr.bits !== 32 || !TRUSTED_NETWORKS.some((range) => cidr.prefix >= range.prefix && addressAllowed(entry.split("/")[0], [range]))) throw new Error("untrusted CIDR");
			cidrs.push(cidr.source);
		} catch {
			throw new Error("origin_allowed_cidrs_invalid");
		}
	}
	if (!isLoopbackAddress(listenHost) && !cidrs.some((cidr) => !isLoopbackAddress(cidr.split("/")[0]))) throw new Error("origin_allowed_cidrs_invalid");
	return Object.freeze([...new Set(cidrs)]);
}
/** Validate both saved settings and local administrative requests. */
function parseOriginSettings(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("origin_settings_invalid");
	const record = value;
	if (Reflect.ownKeys(record).some((key) => ![
		"version",
		"publicOrigin",
		"listenHost",
		"listenPort",
		"allowedCidrs"
	].includes(String(key))) || record.version !== void 0 && record.version !== 1) throw new Error("origin_settings_invalid");
	const listenHost = validateOriginListenHost(record.listenHost === void 0 ? "127.0.0.1" : record.listenHost);
	return Object.freeze({
		version: 1,
		publicOrigin: validateOriginPublicOrigin(record.publicOrigin),
		listenHost,
		listenPort: validateOriginListenPort(record.listenPort === void 0 ? DEFAULT_ORIGIN_LISTEN_PORT : record.listenPort),
		allowedCidrs: validateOriginAllowedCidrs(record.allowedCidrs, listenHost)
	});
}
/** Owns only origin settings; shared paired-device storage is never removed. */
var OriginConfigStore = class {
	ownedRoot;
	stateRoot;
	settingsFile;
	settingsValue;
	errorCode;
	constructor(stateDirectory, ownedRoot = stateDirectory) {
		this.ownedRoot = ownedRoot;
		if (!isAbsolute(stateDirectory)) throw new Error("origin config state directory must be absolute");
		this.stateRoot = resolve(stateDirectory);
		this.settingsFile = join(this.stateRoot, "settings.json");
	}
	async initialize() {
		this.settingsValue = void 0;
		this.errorCode = void 0;
		try {
			await assertManagedParents(this.ownedRoot, this.settingsFile, "origin");
		} catch (_error) {
			this.errorCode = "origin_config_invalid";
			return;
		}
		let entry;
		try {
			entry = await lstat(this.settingsFile);
		} catch (error) {
			if (error.code === "ENOENT") return;
			throw error;
		}
		if (!entry.isFile() || entry.isSymbolicLink() || entry.size > MAX_SETTINGS_BYTES) {
			this.errorCode = "origin_config_invalid";
			return;
		}
		await restrictPrivateFile(this.settingsFile);
		try {
			this.settingsValue = parseOriginSettings(JSON.parse(await readFile(this.settingsFile, "utf8")));
		} catch {
			this.errorCode = "origin_config_invalid";
		}
	}
	status() {
		const settings = this.settingsValue;
		return Object.freeze({
			configured: settings !== void 0,
			...settings === void 0 ? {} : {
				publicOrigin: settings.publicOrigin,
				listenHost: settings.listenHost,
				listenPort: settings.listenPort,
				allowedCidrs: settings.allowedCidrs,
				backendOrigin: "http://" + settings.listenHost + ":" + String(settings.listenPort)
			},
			storagePath: this.stateRoot,
			...this.errorCode === void 0 ? {} : { errorCode: this.errorCode }
		});
	}
	settings() {
		return this.settingsValue;
	}
	async configure(value) {
		const settings = parseOriginSettings(value);
		await writeManagedPrivateFile(this.ownedRoot, this.settingsFile, JSON.stringify(settings) + "\n", "origin");
		this.settingsValue = settings;
		this.errorCode = void 0;
		return this.status();
	}
	async purge() {
		await removeManagedTree(this.ownedRoot, this.settingsFile, "origin");
		this.settingsValue = void 0;
		this.errorCode = void 0;
		return this.status();
	}
};
//#endregion
//#region src/origin-proxy.ts
/** Owns an authenticated HTTP gateway, with no tunnel process or public network probes. */
var OriginController = class {
	options;
	enabled = false;
	initialized = false;
	disposed = false;
	gatewayValue;
	latest = Object.freeze({
		enabled: false,
		state: "off"
	});
	queue = Promise.resolve();
	constructor(options) {
		this.options = options;
	}
	async initialize() {
		await this.enqueue(async () => {
			if (this.disposed) throw new Error("origin_controller_unavailable");
			if (this.initialized) return;
			this.enabled = (await this.options.store.load()).enabled;
			this.initialized = true;
			if (this.enabled) await this.start();
			else this.publish({
				enabled: false,
				state: "off"
			});
		});
	}
	gateway() {
		return this.gatewayValue;
	}
	status() {
		return this.latest;
	}
	async setEnabled(enabled) {
		this.assertAvailable();
		await this.enqueue(async () => {
			this.assertAvailable();
			if (this.enabled === enabled && (!enabled || this.gatewayValue !== void 0)) return;
			if (!enabled) await this.stop();
			await this.options.store.save({
				version: 1,
				enabled
			});
			this.enabled = enabled;
			if (enabled) await this.start();
			else this.publish({
				enabled: false,
				state: "off"
			});
		});
		return this.status();
	}
	async reconnect() {
		this.assertAvailable();
		await this.enqueue(async () => {
			this.assertAvailable();
			if (!this.enabled) {
				await this.options.store.save({
					version: 1,
					enabled: true
				});
				this.enabled = true;
			}
			await this.stop();
			await this.start();
		});
		return this.status();
	}
	/** Reset the switch, retaining both settings and shared remote device pairings. */
	async reset() {
		return this.setEnabled(false);
	}
	/** Stop the listener without changing the durable switch. */
	async close() {
		this.disposed = true;
		await this.enqueue(async () => {
			await this.stop();
			this.publish({
				enabled: this.enabled,
				state: "off"
			});
		});
	}
	assertAvailable() {
		if (!this.initialized || this.disposed) throw new Error("origin_controller_unavailable");
	}
	enqueue(operation) {
		const task = this.queue.then(operation, operation);
		this.queue = task.then(() => void 0, () => void 0);
		return task;
	}
	publish(status) {
		this.latest = Object.freeze({ ...status });
		try {
			this.options.onStatus?.(this.latest);
		} catch {}
	}
	async start() {
		const settings = this.options.config.settings();
		if (settings === void 0) {
			this.publish({
				enabled: true,
				state: "unavailable",
				errorCode: this.options.config.status().errorCode ?? "origin_config_missing"
			});
			return;
		}
		this.publish({
			enabled: true,
			state: "starting",
			origin: settings.publicOrigin
		});
		let gateway;
		try {
			gateway = await this.options.createGateway(settings);
		} catch (error) {
			const code = typeof error === "object" && error !== null && "code" in error ? error.code : void 0;
			this.publish({
				enabled: true,
				state: "error",
				origin: settings.publicOrigin,
				errorCode: code === "EADDRINUSE" ? "origin_listen_port_in_use" : code === "EADDRNOTAVAIL" ? "origin_listen_address_unavailable" : "origin_gateway_start_failed"
			});
			return;
		}
		this.gatewayValue = gateway;
		if (this.disposed) {
			await this.stop();
			return;
		}
		this.publish({
			enabled: true,
			state: "ready",
			origin: settings.publicOrigin,
			backendOrigin: "http://" + settings.listenHost + ":" + String(gateway.address().port)
		});
	}
	async stop() {
		const gateway = this.gatewayValue;
		if (gateway === void 0) return;
		await gateway.close();
		this.gatewayValue = void 0;
		this.publish({
			enabled: this.enabled,
			state: "off"
		});
	}
};
//#endregion
//#region src/cloudflared-component.ts
/** Upper bound for `tar -t` output; a pinned release listing is a few lines. */
const MAX_ARCHIVE_LIST_BYTES = 1048576;
const MAX_ARCHIVE_ENTRIES = 256;
const DOWNLOAD_TIMEOUT_MS = 3e5;
const CLOUDFLARED_VERSION = "2026.9.1";
/** Pinned official cloudflared release metadata for supported desktop targets. */
const CLOUDFLARED_COMPONENT_RELEASES = Object.freeze(Object.fromEntries([
	{
		version: CLOUDFLARED_VERSION,
		platform: "win32",
		arch: "x64",
		downloadUrl: `https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/cloudflared-windows-amd64.exe`,
		downloadBytes: 54976432,
		downloadSha256: "2837888cc0f5d58f15b6dc478376de90b4d3ba5241c7947455d1e0a0df429712",
		executableName: "cloudflared.exe",
		executableBytes: 54976432,
		executableSha256: "2837888cc0f5d58f15b6dc478376de90b4d3ba5241c7947455d1e0a0df429712"
	},
	{
		version: CLOUDFLARED_VERSION,
		platform: "linux",
		arch: "x64",
		downloadUrl: `https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/cloudflared-linux-amd64`,
		downloadBytes: 39838488,
		downloadSha256: "03f1f25d1cc93b9ad6c60569d44060bc4f17ed97075760ed8cfca4b12dcd68cc",
		executableName: "cloudflared",
		executableBytes: 39838488,
		executableSha256: "03f1f25d1cc93b9ad6c60569d44060bc4f17ed97075760ed8cfca4b12dcd68cc"
	},
	{
		version: CLOUDFLARED_VERSION,
		platform: "linux",
		arch: "arm64",
		downloadUrl: `https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/cloudflared-linux-arm64`,
		downloadBytes: 37466252,
		downloadSha256: "3d97437c71848bd8df68041e12436b484a661d95073ea1937f01a845ce88faa3",
		executableName: "cloudflared",
		executableBytes: 37466252,
		executableSha256: "3d97437c71848bd8df68041e12436b484a661d95073ea1937f01a845ce88faa3"
	},
	{
		version: CLOUDFLARED_VERSION,
		platform: "darwin",
		arch: "x64",
		downloadUrl: `https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/cloudflared-darwin-amd64.tgz`,
		downloadBytes: 21118723,
		downloadSha256: "ff0d3b51d5ff70eceef89d6b32145fee985018a2174596a5dbe405e2766e2ac4",
		executableName: "cloudflared",
		executableBytes: 41731488,
		executableSha256: "1ea07ae775b03236bd6be18ca1848d6bdc4af2f4f3bce398823b5a36e5761b75",
		archive: {
			format: "tgz",
			member: "cloudflared"
		}
	},
	{
		version: CLOUDFLARED_VERSION,
		platform: "darwin",
		arch: "arm64",
		downloadUrl: `https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/cloudflared-darwin-arm64.tgz`,
		downloadBytes: 19217478,
		downloadSha256: "c27ab8fd0aa489449e3d201eb02f957ef460a13b613662928b1b23394bf1bcfe",
		executableName: "cloudflared",
		executableBytes: 38893072,
		executableSha256: "9a0b19f67dc7a3011bc6b972c7ce06a5fcea8784ac6bd599ffa382ea4aeb5a6e",
		archive: {
			format: "tgz",
			member: "cloudflared"
		}
	}
].map((release) => [`${release.platform}-${release.arch}`, Object.freeze(release)])));
/**
* Canonical release metadata. New code should select from
* {@link CLOUDFLARED_COMPONENT_RELEASES} by platform and architecture; this
* alias preserves the original Windows x64 entry for existing callers.
*/
const CLOUDFLARED_COMPONENT_RELEASE = CLOUDFLARED_COMPONENT_RELEASES["win32-x64"];
const DOWNLOAD_PAGE = "https://github.com/cloudflare/cloudflared/releases";
const TERMS_URL = "https://www.cloudflare.com/website-terms/";
function inside$1(parent, child) {
	const candidate = relative(parent, child);
	return candidate !== "" && !candidate.startsWith("..") && !isAbsolute(candidate);
}
async function sha256(file) {
	return createHash("sha256").update(await readFile(file)).digest("hex");
}
async function regularFile(file, expectedBytes) {
	try {
		const stat = await lstat(file);
		return stat.isFile() && !stat.isSymbolicLink() && (expectedBytes === void 0 || stat.size === expectedBytes);
	} catch (error) {
		if (error.code === "ENOENT") return false;
		throw error;
	}
}
async function runCapture(file, args) {
	return new Promise((resolveRun, reject) => {
		execFile(file, [...args], {
			windowsHide: true,
			timeout: 12e4,
			maxBuffer: MAX_ARCHIVE_LIST_BYTES,
			encoding: "utf8"
		}, (error, stdout) => {
			if (error === null) resolveRun(stdout);
			else reject(error);
		});
	});
}
/** Reject absolute, traversing, or Windows-shaped archive members. */
function validatedArchiveEntry(rawEntry) {
	if (rawEntry.length === 0 || rawEntry.includes("\\") || rawEntry.includes("\0") || rawEntry.startsWith("/") || /^[a-zA-Z]:/u.test(rawEntry)) throw new Error("cloudflared_archive_path_invalid");
	const segments = rawEntry.replace(/\/$/u, "").split("/");
	if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) throw new Error("cloudflared_archive_path_invalid");
	return segments;
}
/** Select exactly one archive member named `member`, wherever it sits in the tree. */
function selectCloudflaredArchiveEntry(entries, member) {
	if (entries.length === 0 || entries.length > MAX_ARCHIVE_ENTRIES) throw new Error("cloudflared_archive_entries_invalid");
	let selected;
	for (const entry of entries) if (validatedArchiveEntry(entry).at(-1) === member) {
		if (selected !== void 0) throw new Error("cloudflared_archive_executable_ambiguous");
		selected = entry.replace(/\/$/u, "");
	}
	if (selected === void 0) throw new Error("cloudflared_archive_executable_missing");
	return selected;
}
/**
* Unpack the pinned member out of a `.tgz` using the system `tar`, which ships
* with Windows 10+, macOS, and every supported Linux base.
*/
async function defaultExtractArtifact(archive, destination, member) {
	const tar = process.platform === "win32" ? "tar.exe" : "tar";
	const selected = selectCloudflaredArchiveEntry((await runCapture(tar, ["-tzf", archive])).split(/\r?\n/u).filter((entry) => entry.length > 0), member);
	const unpacked = join(destination, "archive");
	await mkdir(unpacked, {
		recursive: true,
		mode: 448
	});
	await runCapture(tar, [
		"-xzf",
		archive,
		"-C",
		unpacked,
		selected
	]);
	const extracted = join(unpacked, ...validatedArchiveEntry(selected));
	if (!await regularFile(extracted)) throw new Error("cloudflared_archive_executable_invalid");
	await copyFile(extracted, join(destination, member));
}
async function defaultFetchArtifact(url, signal, expectedBytes) {
	return downloadPinnedArtifact({
		url,
		expectedBytes,
		errorPrefix: "cloudflared",
		signal
	});
}
/** Select the pinned artifact for one host, or undefined where unsupported. */
function lookupRelease(platform, arch) {
	return CLOUDFLARED_COMPONENT_RELEASES[`${platform}-${arch}`];
}
/** Owns the optional cloudflared binary inside DSH Mobile state. */
var CloudflaredComponentManager = class {
	executable;
	componentRoot;
	componentStorage;
	stateRoot;
	logRoot;
	stagingRoot;
	stateDirectory;
	platform;
	arch;
	release;
	fetchArtifact;
	extractArtifact;
	installed = false;
	errorCode;
	queue = Promise.resolve();
	constructor(options) {
		if (!isAbsolute(options.stateDirectory)) throw new Error("cloudflared state directory must be absolute");
		const stateDirectory = resolve(options.stateDirectory);
		this.stateDirectory = stateDirectory;
		this.platform = options.platform ?? process.platform;
		this.arch = options.arch ?? process.arch;
		this.release = lookupRelease(this.platform, this.arch);
		this.componentRoot = join(stateDirectory, "components", "cloudflared");
		this.componentStorage = join(this.componentRoot, this.release?.version ?? CLOUDFLARED_VERSION);
		this.executable = join(this.componentStorage, this.release?.executableName ?? "cloudflared");
		this.stateRoot = join(stateDirectory, "state", "cloudflared");
		this.logRoot = join(stateDirectory, "logs", "cloudflared");
		this.stagingRoot = join(stateDirectory, "staging", "cloudflared");
		for (const child of [
			this.componentRoot,
			this.componentStorage,
			this.stateRoot,
			this.logRoot,
			this.stagingRoot
		]) if (!inside$1(stateDirectory, child)) throw new Error("cloudflared component path escaped its state directory");
		const release = this.release;
		this.fetchArtifact = options.fetchArtifact ?? ((url, signal) => defaultFetchArtifact(url, signal, release?.downloadBytes ?? 0));
		this.extractArtifact = options.extractArtifact ?? defaultExtractArtifact;
	}
	/** Inspect the managed binary without using any global cloudflared state. */
	async initialize() {
		const release = this.release;
		this.installed = false;
		this.errorCode = void 0;
		try {
			await assertManagedParents(this.stateDirectory, this.executable, "cloudflared");
			this.installed = release !== void 0 && await regularFile(this.executable, release.executableBytes);
			if (this.installed && release !== void 0 && await sha256(this.executable) !== release.executableSha256) {
				this.installed = false;
				this.errorCode = "cloudflared_component_invalid";
			}
		} catch (_error) {
			this.installed = false;
			this.errorCode = "cloudflared_component_invalid";
		}
	}
	/** Return a safe status that never includes machine-specific account data. */
	status() {
		const release = this.release ?? CLOUDFLARED_COMPONENT_RELEASE;
		return Object.freeze({
			supported: this.release !== void 0,
			installed: this.installed,
			version: release.version,
			downloadBytes: release.downloadBytes,
			installedBytes: release.executableBytes,
			sourceUrl: release.downloadUrl,
			downloadPage: DOWNLOAD_PAGE,
			termsUrl: TERMS_URL,
			storagePath: this.componentRoot,
			...this.errorCode === void 0 ? {} : { errorCode: this.errorCode }
		});
	}
	/** Download, verify, and install the pinned cloudflared executable after explicit confirmation. */
	install() {
		return this.enqueue(async () => {
			const release = this.release;
			if (release === void 0) throw new Error("cloudflared_component_unsupported");
			await assertManagedParents(this.stateDirectory, this.executable, "cloudflared");
			await ensureManagedDirectory(this.stateDirectory, this.stagingRoot, "cloudflared");
			const staging = await mkdtemp(join(this.stagingRoot, "install-"));
			try {
				const controller = new AbortController();
				const timeout = setTimeout(() => {
					controller.abort();
				}, DOWNLOAD_TIMEOUT_MS);
				timeout.unref();
				let bytes;
				try {
					bytes = await this.fetchArtifact(release.downloadUrl, controller.signal);
				} finally {
					clearTimeout(timeout);
				}
				if (bytes.byteLength !== release.downloadBytes) throw new Error("cloudflared_download_size_mismatch");
				if (createHash("sha256").update(bytes).digest("hex") !== release.downloadSha256) throw new Error("cloudflared_download_hash_mismatch");
				const staged = join(staging, release.executableName);
				if (release.archive === void 0) await writeFile(staged, bytes, {
					flag: "wx",
					mode: 384
				});
				else {
					const downloaded = join(staging, `${release.executableName}.download`);
					await writeFile(downloaded, bytes, {
						flag: "wx",
						mode: 384
					});
					try {
						await this.extractArtifact(downloaded, staging, release.archive.member);
					} finally {
						await rm(downloaded, { force: true });
					}
				}
				await chmod(staged, 448);
				if (!await regularFile(staged, release.executableBytes) || await sha256(staged) !== release.executableSha256) throw new Error("cloudflared_executable_hash_mismatch");
				const candidate = join(this.componentRoot, `.install-${randomBytes(12).toString("hex")}`);
				await ensureManagedDirectory(this.stateDirectory, candidate, "cloudflared");
				try {
					await copyFile(staged, join(candidate, release.executableName));
					await chmod(join(candidate, release.executableName), 448);
					await replaceManagedDirectory(this.stateDirectory, this.componentStorage, candidate, "cloudflared");
				} catch (error) {
					try {
						await removeManagedTree(this.stateDirectory, candidate, "cloudflared");
					} catch (_cleanupError) {
						process.emitWarning("cloudflared candidate cleanup failed", { code: "DSH_MOBILE_COMPONENT_CLEANUP_FAILED" });
					}
					throw error;
				}
				this.installed = true;
				this.errorCode = void 0;
			} catch (error) {
				try {
					await assertManagedParents(this.stateDirectory, this.executable, "cloudflared");
					this.installed = await regularFile(this.executable, release.executableBytes) && await sha256(this.executable) === release.executableSha256;
				} catch (_inspectionError) {
					this.installed = false;
				}
				throw error;
			} finally {
				await removeManagedTree(this.stateDirectory, staging, "cloudflared");
			}
		});
	}
	/** Remove every cloudflared file owned by DSH Mobile without touching global state. */
	purge() {
		return this.enqueue(async () => {
			await removeManagedPaths(this.stateDirectory, [
				this.componentRoot,
				this.stateRoot,
				this.logRoot,
				this.stagingRoot
			], "cloudflared");
			this.installed = false;
			this.errorCode = void 0;
		});
	}
	enqueue(operation) {
		const task = this.queue.then(operation, operation);
		this.queue = task.then(() => void 0, () => void 0);
		return task.then(() => this.status());
	}
};
//#endregion
//#region src/cloudflared.ts
const MAX_LOG_BUFFER_BYTES$1 = 65536;
/**
* A quick tunnel has to be allocated and registered with the Cloudflare edge
* before the public hostname appears. That is slower than a cpolar control
* handshake but still bounded; 60 s keeps a genuinely stalled client from
* looking healthy for longer than a user will wait.
*/
const START_TIMEOUT_MS$1 = 6e4;
/**
* How many startup-timeout rounds a named tunnel may wait through while its
* connector process is still alive. A rebooted PC often autostarts DSH before
* Wi-Fi / VPN / DNS is usable; cloudflared retries the edge on its own, so
* killing it after a single 60 s window turns a slow boot into a manual
* reconnect loop. An exited connector (bad token, bad config) still fails fast
* on the first round.
*/
const NAMED_STARTUP_ROUNDS = 5;
const CLOUDFLARED_HOST_SUFFIX = ".trycloudflare.com";
/**
* Subdomains Cloudflare reserves for its own control plane.
*
* The quick-tunnel banner prints `https://api.trycloudflare.com` (the registration API) before it
* prints the tunnel's own hostname, and that address satisfies a bare suffix check. Adopting it
* would put the API host in the pairing QR code, where the phone gets `{"code":10005","message":
* "Method Not Allowed"}` instead of DSH. A quick tunnel is always one random label under the
* suffix, so the reserved single labels are refused outright.
*/
const RESERVED_CLOUDFLARED_LABELS = Object.freeze([
	"api",
	"www",
	"update",
	"login"
]);
function publicStatus$2(status) {
	return Object.freeze({
		enabled: status.enabled,
		state: status.state,
		...status.origin === void 0 ? {} : { origin: status.origin },
		...status.errorCode === void 0 ? {} : { errorCode: status.errorCode }
	});
}
/**
* Whether a hostname is a quick-tunnel host: exactly one random label under the provider suffix,
* never one of the reserved control-plane labels.
*/
function isCloudflaredHost(hostname) {
	const lower = hostname.toLowerCase();
	if (!lower.endsWith(CLOUDFLARED_HOST_SUFFIX)) return false;
	const label = lower.slice(0, -18);
	return label !== "" && !label.includes(".") && !RESERVED_CLOUDFLARED_LABELS.includes(label);
}
/**
* Extract a validated public HTTPS origin from one cloudflared output line.
*
* Quick tunnels print the public hostname inside a decorated banner, so the
* candidate is taken from the line and then re-parsed as a URL: a lookalike such
* as `https://x.trycloudflare.com.evil.test` fails the hostname check instead of
* being truncated into an accepted origin.
*/
function parseCloudflaredOrigin(line) {
	if (!line.toLowerCase().includes("trycloudflare.com")) return void 0;
	const match = /https?:\/\/[^\s"'|<>]+/u.exec(line);
	if (match === null) return void 0;
	const candidate = match[0].replace(/[),.;:]+$/u, "");
	let url;
	try {
		url = new URL(candidate);
	} catch {
		throw new Error("invalid_cloudflared_origin");
	}
	if (url.protocol !== "https:" || url.port !== "" || !isCloudflaredHost(url.hostname) || url.pathname !== "/" || url.search !== "" || url.hash !== "" || url.username !== "" || url.password !== "") throw new Error("invalid_cloudflared_origin");
	return url.origin;
}
/**
* Whether one cloudflared log line reports an established edge connection.
*
* A named tunnel prints no banner, so registration is the only signal that the
* connector reached Cloudflare and the public hostname can serve traffic. Both
* the current and the older wording are accepted; anything else is ignored so a
* chatty log line cannot be mistaken for readiness.
*/
function isCloudflaredRegistration(line) {
	return /registered tunnel connection/iu.test(line) || /connection\s+[0-9a-f][0-9a-f-]{7,}\s+registered/iu.test(line);
}
async function reserveLoopbackPort$1(requestedPort) {
	const server = createServer((socket) => {
		socket.destroy();
	});
	await new Promise((resolveListen, reject) => {
		server.once("error", reject);
		server.listen(requestedPort ?? 0, "127.0.0.1", () => {
			server.off("error", reject);
			resolveListen();
		});
	});
	const address = server.address();
	if (address === null || typeof address === "string") {
		server.close();
		throw new Error("cloudflared_port_reservation_failed");
	}
	let released = false;
	return {
		port: address.port,
		release: async () => {
			if (released) return;
			released = true;
			await new Promise((resolveClose) => {
				server.close(() => resolveClose());
			});
		}
	};
}
function spawnCloudflaredProcess(executable, args, environment) {
	return spawn(executable, [...args], {
		env: environment,
		shell: false,
		stdio: [
			"pipe",
			"pipe",
			"pipe"
		],
		windowsHide: true
	});
}
function withoutProxyEnvironment$1(environment) {
	const blocked = /* @__PURE__ */ new Set([
		"HTTP_PROXY",
		"HTTPS_PROXY",
		"ALL_PROXY",
		"NO_PROXY"
	]);
	return Object.fromEntries(Object.entries(environment).filter(([name]) => !blocked.has(name.toUpperCase())));
}
/**
* Owns an installed cloudflared client and a provider-specific DSH remote gateway.
*
* Quick tunnels allocate a random hostname and a random forward port on every
* start. Named tunnels instead read an account token and a stable public
* hostname from the tunnel store, forward to the configured loopback port, and
* learn readiness from the connector's registration line rather than a banner.
*/
var CloudflaredController = class {
	options;
	enabled = false;
	initialized = false;
	disposed = false;
	child;
	gatewayValue;
	reservation;
	generation = 0;
	buffer = "";
	mode = "quick";
	namedOrigin;
	latest = publicStatus$2({
		enabled: false,
		state: "off"
	});
	queue = Promise.resolve();
	startupTimer;
	startupRounds = 0;
	constructor(options) {
		this.options = options;
		if (!isAbsolute(options.executable)) throw new Error("cloudflared executable path must be absolute");
	}
	/** Restore the remembered cloudflared switch independently from LAN and other providers. */
	async initialize(initialState) {
		const state = initialState ?? await this.options.store.load();
		this.enabled = state.enabled;
		this.initialized = true;
		if (this.enabled) await this.start();
		else this.publish({
			enabled: false,
			state: "off"
		});
	}
	/** Return the active cloudflared-backed DSH gateway. */
	gateway() {
		return this.gatewayValue;
	}
	/** Return state safe for the desktop control UI. */
	status() {
		return publicStatus$2(this.latest);
	}
	/** Enable or disable cloudflared without changing LAN or other provider state. */
	async setEnabled(enabled) {
		if (!this.initialized || this.disposed) throw new Error("cloudflared controller is unavailable");
		await this.enqueue(async () => {
			if (this.enabled === enabled && (enabled === false || this.child !== void 0)) return;
			await this.options.store.save({
				version: 1,
				enabled
			});
			this.enabled = enabled;
			if (!enabled) await this.stop();
			if (enabled) await this.start();
			else this.publish({
				enabled: false,
				state: "off"
			});
		});
		return this.status();
	}
	/** Restart cloudflared and allocate a fresh quick tunnel. */
	async reconnect() {
		if (!this.initialized || this.disposed) throw new Error("cloudflared controller is unavailable");
		await this.enqueue(async () => {
			if (!this.enabled) {
				await this.options.store.save({
					version: 1,
					enabled: true
				});
				this.enabled = true;
			}
			await this.stop();
			await this.start();
		});
		return this.status();
	}
	/** Disable cloudflared without deleting the installed component. */
	async reset() {
		if (!this.initialized || this.disposed) throw new Error("cloudflared controller is unavailable");
		await this.enqueue(async () => {
			await this.options.store.save({
				version: 1,
				enabled: false
			});
			this.enabled = false;
			await this.stop();
			this.publish({
				enabled: false,
				state: "off"
			});
		});
		return this.status();
	}
	/** Stop owned resources without changing the remembered switch. */
	async close() {
		if (this.disposed) return;
		this.disposed = true;
		await this.enqueue(() => this.stop());
	}
	enqueue(operation) {
		const task = this.queue.then(operation, operation);
		this.queue = task.then(() => void 0, () => void 0);
		return task;
	}
	publish(status) {
		this.latest = publicStatus$2(status);
		try {
			this.options.onStatus?.(this.status());
		} catch {}
	}
	async start() {
		const generation = ++this.generation;
		let executableEntry;
		try {
			executableEntry = await lstat(this.options.executable);
		} catch {
			this.publish({
				enabled: true,
				state: "unavailable",
				errorCode: "cloudflared_component_missing"
			});
			return;
		}
		if (!executableEntry.isFile() || executableEntry.isSymbolicLink()) {
			this.publish({
				enabled: true,
				state: "unavailable",
				errorCode: "cloudflared_component_invalid"
			});
			return;
		}
		const settings = this.options.tunnel.settings();
		const named = settings.mode === "named" ? settings : void 0;
		this.mode = settings.mode;
		this.namedOrigin = named === void 0 ? void 0 : `https://${named.hostname}`;
		let reservation;
		try {
			reservation = await reserveLoopbackPort$1(named?.port);
		} catch (error) {
			const conflict = error?.code === "EADDRINUSE";
			this.publish({
				enabled: true,
				state: "error",
				errorCode: conflict ? named === void 0 ? "cloudflared_port_unavailable" : "cloudflared_tunnel_port_unavailable" : "cloudflared_port_reservation_failed"
			});
			return;
		}
		this.reservation = reservation;
		this.buffer = "";
		this.startupRounds = 0;
		this.publish({
			enabled: true,
			state: "starting"
		});
		if (named !== void 0) {
			const origin = this.namedOrigin;
			this.publish({
				enabled: true,
				state: "connecting",
				origin
			});
			await reservation.release();
			if (this.reservation === reservation) this.reservation = void 0;
			let gateway;
			try {
				gateway = await this.options.createGateway(origin, reservation.port);
			} catch (error) {
				const conflict = error?.code === "EADDRINUSE";
				this.publish({
					enabled: true,
					state: "error",
					errorCode: conflict ? "cloudflared_tunnel_port_unavailable" : "gateway_start_failed"
				});
				return;
			}
			if (generation !== this.generation || !this.enabled || this.disposed) {
				await gateway.close();
				return;
			}
			this.gatewayValue = gateway;
		}
		const args = named === void 0 ? [
			"tunnel",
			"--url",
			`http://127.0.0.1:${String(reservation.port)}`,
			"--no-autoupdate"
		] : [
			"tunnel",
			"--no-autoupdate",
			"run"
		];
		const environment = withoutProxyEnvironment$1(process.env);
		if (named !== void 0) environment.TUNNEL_TOKEN = named.token;
		const child = (this.options.spawnProcess ?? spawnCloudflaredProcess)(this.options.executable, args, environment);
		this.child = child;
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk) => {
			this.consume(generation, String(chunk));
		});
		child.stderr.on("data", (chunk) => {
			this.consume(generation, String(chunk));
		});
		child.once("error", () => {
			this.enqueue(() => this.failGeneration(generation, "cloudflared_launch_failed"));
		});
		child.once("close", (code) => {
			if (generation !== this.generation || this.child !== child) return;
			this.child = void 0;
			if (this.enabled) this.enqueue(() => this.failGeneration(generation, code === 0 ? "cloudflared_stopped" : "cloudflared_exited"));
		});
		this.armStartupTimer(generation);
	}
	armStartupTimer(generation) {
		if (this.startupTimer !== void 0) clearTimeout(this.startupTimer);
		this.startupTimer = setTimeout(() => {
			this.enqueue(() => this.checkStartupTimeout(generation));
		}, this.options.startupTimeoutMs ?? START_TIMEOUT_MS$1);
		this.startupTimer.unref();
	}
	/**
	* Give a live named connector more time instead of killing it: it retries the
	* edge on its own and usually registers once the rebooted network is usable.
	* A dead connector, or an exhausted budget, fails the generation as before.
	*/
	async checkStartupTimeout(generation) {
		if (generation !== this.generation || !this.enabled || this.disposed) return;
		if (this.latest.state === "ready") return;
		const childAlive = this.child !== void 0 && this.child.exitCode === null;
		const budget = this.options.maxStartupRounds ?? NAMED_STARTUP_ROUNDS;
		if (this.mode === "named" && childAlive && this.startupRounds + 1 < budget) {
			this.startupRounds += 1;
			this.armStartupTimer(generation);
			return;
		}
		await this.failGeneration(generation, "cloudflared_start_timeout");
	}
	consume(generation, chunk) {
		if (generation !== this.generation) return;
		this.buffer += chunk;
		if (Buffer.byteLength(this.buffer, "utf8") > MAX_LOG_BUFFER_BYTES$1 && !this.buffer.includes("\n")) {
			this.enqueue(() => this.failGeneration(generation, "cloudflared_invalid_output"));
			return;
		}
		while (true) {
			const newline = this.buffer.indexOf("\n");
			if (newline < 0) return;
			const line = this.buffer.slice(0, newline).replace(/\r$/u, "");
			this.buffer = this.buffer.slice(newline + 1);
			if (this.mode === "named") {
				if (isCloudflaredRegistration(line)) this.enqueue(() => this.confirmNamedReady(generation));
				continue;
			}
			let origin;
			try {
				origin = parseCloudflaredOrigin(line);
			} catch {
				this.enqueue(() => this.failGeneration(generation, "cloudflared_invalid_origin"));
				return;
			}
			if (origin !== void 0) this.enqueue(() => this.attachGateway(generation, origin));
		}
	}
	/** Mark a named tunnel ready once the connector has registered with the edge. */
	async confirmNamedReady(generation) {
		if (generation !== this.generation || !this.enabled || this.disposed) return;
		if (this.gatewayValue === void 0 || this.latest.state === "ready") return;
		if (this.startupTimer !== void 0) clearTimeout(this.startupTimer);
		this.startupTimer = void 0;
		this.publish({
			enabled: true,
			state: "ready",
			...this.namedOrigin === void 0 ? {} : { origin: this.namedOrigin }
		});
	}
	async attachGateway(generation, origin) {
		if (generation !== this.generation || !this.enabled || this.disposed) return;
		const current = this.gatewayValue;
		if (current !== void 0) {
			if (current.address().origin === origin) return;
			await this.rotateGateway(generation, origin, current);
			return;
		}
		const reservation = this.reservation;
		if (reservation === void 0) return;
		this.publish({
			enabled: true,
			state: "connecting",
			origin
		});
		await reservation.release();
		if (this.reservation === reservation) this.reservation = void 0;
		let gateway;
		try {
			gateway = await this.options.createGateway(origin, reservation.port);
		} catch {
			await this.failGeneration(generation, "gateway_start_failed");
			return;
		}
		if (generation !== this.generation || !this.enabled || this.disposed || this.child === void 0) {
			await gateway.close();
			return;
		}
		this.gatewayValue = gateway;
		if (this.startupTimer !== void 0) clearTimeout(this.startupTimer);
		this.startupTimer = void 0;
		this.publish({
			enabled: true,
			state: "ready",
			origin
		});
	}
	/** Replace the gateway authority when a quick tunnel restarts on a new hostname. */
	async rotateGateway(generation, origin, current) {
		const listenPort = current.address().port;
		if (this.gatewayValue === current) this.gatewayValue = void 0;
		this.publish({
			enabled: true,
			state: "connecting",
			origin
		});
		try {
			await current.close();
		} catch {
			await this.failGeneration(generation, "gateway_start_failed");
			return;
		}
		if (generation !== this.generation || !this.enabled || this.disposed || this.child === void 0) return;
		let replacement;
		try {
			replacement = await this.options.createGateway(origin, listenPort);
		} catch {
			await this.failGeneration(generation, "gateway_start_failed");
			return;
		}
		if (generation !== this.generation || !this.enabled || this.disposed || this.child === void 0) {
			await replacement.close();
			return;
		}
		this.gatewayValue = replacement;
		this.publish({
			enabled: true,
			state: "ready",
			origin
		});
	}
	async failGeneration(generation, code) {
		if (generation !== this.generation) return;
		await this.stopProcessAndGateway();
		if (this.enabled) this.publish({
			enabled: true,
			state: "error",
			errorCode: code
		});
	}
	async stop() {
		++this.generation;
		await this.stopProcessAndGateway();
	}
	async stopProcessAndGateway() {
		if (this.startupTimer !== void 0) clearTimeout(this.startupTimer);
		this.startupTimer = void 0;
		const reservation = this.reservation;
		this.reservation = void 0;
		const child = this.child;
		this.child = void 0;
		const gateway = this.gatewayValue;
		this.gatewayValue = void 0;
		await settleRemoteResources([
			() => reservation?.release(),
			() => child !== void 0 && child.exitCode === null ? terminateRemoteProcess(child) : void 0,
			() => gateway?.close()
		], "cloudflared resource cleanup failed");
	}
};
//#endregion
//#region src/cloudflared-tunnel.ts
const MAX_CONFIG_BYTES$1 = 8192;
const QUICK_TUNNEL_SUFFIX = ".trycloudflare.com";
/** Cloudflare's own tunnel-routing domain; it can never be a public hostname. */
const TUNNEL_ROUTING_SUFFIX = ".cfargotunnel.com";
/**
* The bare registrable names behind those suffixes. A suffix test alone accepts
* them, yet Cloudflare owns both apexes outright, so neither can ever be routed to
* a customer tunnel.
*/
const RESERVED_APEX_NAMES = Object.freeze([QUICK_TUNNEL_SUFFIX.slice(1), TUNNEL_ROUTING_SUFFIX.slice(1)]);
/** Ports below this need privileges on every supported platform. */
const MIN_PORT = 1024;
const MAX_PORT = 65535;
/**
* The LAN gateway's HTTPS port, held by the plugin for as long as DSH runs. It is
* never available to a tunnel, so a configuration naming it must be refused up
* front rather than failing later as a generic "port in use".
*/
const RESERVED_LAN_GATEWAY_PORT = 6666;
const MAX_TOKEN_LENGTH = 4096;
function hostname$1(value) {
	if (value.length > 253 || !value.includes(".")) return false;
	return value.split(".").every((label) => label.length >= 1 && label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(label));
}
/**
* Validate the public hostname Cloudflare routes to this tunnel.
*
* The name must be a real DNS name, not an IP literal or a wildcard, and it
* cannot sit under Cloudflare's own control-plane suffixes: `trycloudflare.com`
* belongs to quick tunnels, and a `cfargotunnel.com` name is the routing target
* rather than a routable public address.
*/
function validateCloudflaredTunnelHostname(value) {
	if (typeof value !== "string" || value !== value.trim() || value.length === 0 || value.length > 253) throw new Error("cloudflared_tunnel_hostname_invalid");
	const normalized = value.toLowerCase().replace(/\.$/u, "");
	if (isIP(normalized) !== 0 || !hostname$1(normalized) || normalized.includes("*") || RESERVED_APEX_NAMES.includes(normalized) || normalized.endsWith(QUICK_TUNNEL_SUFFIX) || normalized.endsWith(TUNNEL_ROUTING_SUFFIX)) throw new Error("cloudflared_tunnel_hostname_invalid");
	return normalized;
}
/** Validate the stable loopback port Cloudflare's ingress forwards to. */
function validateCloudflaredTunnelPort(value) {
	if (!Number.isSafeInteger(value) || Number(value) < MIN_PORT || Number(value) > MAX_PORT) throw new Error("cloudflared_tunnel_port_invalid");
	if (value === RESERVED_LAN_GATEWAY_PORT) throw new Error("cloudflared_tunnel_port_reserved");
	return Number(value);
}
/**
* Validate a connector token before durable storage.
*
* A token is a base64url-encoded JSON blob that carries the account, tunnel id
* and tunnel secret; the provider passes it through the environment rather than
* the command line, and it is never returned to any client.
*/
function validateCloudflaredTunnelToken(value) {
	if (typeof value !== "string" || value !== value.trim() || value.length < 32 || value.length > MAX_TOKEN_LENGTH || !/^[A-Za-z0-9_=+/-]+$/u.test(value)) throw new Error("cloudflared_tunnel_token_invalid");
	return value;
}
/** Parse tunnel settings at the request and filesystem boundaries. */
function parseCloudflaredTunnelSettings(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("cloudflared_tunnel_settings_invalid");
	const record = value;
	const allowed = [
		"version",
		"mode",
		"token",
		"hostname",
		"port"
	];
	if (Reflect.ownKeys(record).some((key) => !allowed.includes(String(key)))) throw new Error("cloudflared_tunnel_settings_invalid");
	if (record.version !== void 0 && record.version !== 1) throw new Error("cloudflared_tunnel_settings_invalid");
	const mode = record.mode ?? "quick";
	if (mode === "quick") {
		if (record.token !== void 0 || record.hostname !== void 0 || record.port !== void 0) throw new Error("cloudflared_tunnel_settings_invalid");
		return Object.freeze({
			version: 1,
			mode: "quick"
		});
	}
	if (mode !== "named") throw new Error("cloudflared_tunnel_settings_invalid");
	return Object.freeze({
		version: 1,
		mode: "named",
		token: validateCloudflaredTunnelToken(record.token),
		hostname: validateCloudflaredTunnelHostname(record.hostname),
		port: validateCloudflaredTunnelPort(record.port)
	});
}
/**
* Merge a partial panel request with the saved named-tunnel settings so a blank
* field keeps its stored value. The token in particular is write-only, so the
* panel submits an empty string to mean "keep the existing connector token".
*/
function mergeSavedCloudflaredTunnelSettings(partial, saved) {
	const requested = partial.mode ?? saved?.mode ?? "quick";
	if (requested !== "quick" && requested !== "named") throw new Error("cloudflared_tunnel_settings_invalid");
	if (requested === "quick") return parseCloudflaredTunnelSettings({
		version: 1,
		mode: "quick"
	});
	const previous = saved?.mode === "named" ? saved : void 0;
	const token = partial.token === "" || partial.token === void 0 ? previous?.token : partial.token;
	const hostname = partial.hostname === "" || partial.hostname === void 0 ? previous?.hostname : partial.hostname;
	const port = partial.port === void 0 || partial.port === "" ? previous?.port : partial.port;
	if (token === void 0 || hostname === void 0 || port === void 0) throw new Error("cloudflared_tunnel_config_missing");
	return parseCloudflaredTunnelSettings({
		version: 1,
		mode: "named",
		token,
		hostname,
		port
	});
}
/** Owns the private cloudflared tunnel configuration for one DSH installation. */
var CloudflaredTunnelStore = class {
	ownedRoot;
	stateRoot;
	settingsFile;
	settingsValue = Object.freeze({
		version: 1,
		mode: "quick"
	});
	errorCode;
	constructor(stateDirectory, ownedRoot = stateDirectory) {
		this.ownedRoot = ownedRoot;
		if (!isAbsolute(stateDirectory)) throw new Error("cloudflared tunnel state directory must be absolute");
		this.stateRoot = resolve(stateDirectory);
		this.settingsFile = join(this.stateRoot, "tunnel.json");
	}
	/** Load private settings while rejecting links, oversized files and unknown fields. */
	async initialize() {
		this.settingsValue = Object.freeze({
			version: 1,
			mode: "quick"
		});
		this.errorCode = void 0;
		try {
			await assertManagedParents(this.ownedRoot, this.settingsFile, "cloudflared");
		} catch (_error) {
			this.errorCode = "cloudflared_tunnel_config_invalid";
			return;
		}
		let entry;
		try {
			entry = await lstat(this.settingsFile);
		} catch (error) {
			if (error.code === "ENOENT") return;
			throw error;
		}
		if (!entry.isFile() || entry.isSymbolicLink() || entry.size > MAX_CONFIG_BYTES$1) {
			this.errorCode = "cloudflared_tunnel_config_invalid";
			return;
		}
		await restrictPrivateFile(this.settingsFile);
		try {
			this.settingsValue = parseCloudflaredTunnelSettings(JSON.parse(await readFile(this.settingsFile, "utf8")));
			this.errorCode = void 0;
		} catch {
			this.settingsValue = Object.freeze({
				version: 1,
				mode: "quick"
			});
			this.errorCode = "cloudflared_tunnel_config_invalid";
		}
	}
	/** Return configuration metadata without exposing the connector token. */
	status() {
		const settings = this.settingsValue;
		return Object.freeze({
			mode: settings.mode,
			configured: settings.mode === "named",
			...settings.mode === "named" ? {
				hostname: settings.hostname,
				port: settings.port
			} : {},
			storagePath: this.stateRoot,
			...this.errorCode === void 0 ? {} : { errorCode: this.errorCode }
		});
	}
	/** Return private settings only to the provider lifecycle. */
	settings() {
		return this.settingsValue;
	}
	/** Atomically replace the tunnel configuration. */
	async configure(value) {
		const settings = parseCloudflaredTunnelSettings(value);
		if (settings.mode === "quick") await removeManagedTree(this.ownedRoot, this.settingsFile, "cloudflared");
		else try {
			await writeManagedPrivateFile(this.ownedRoot, this.settingsFile, `${JSON.stringify(settings)}\n`, "cloudflared");
		} catch (error) {
			if (error instanceof Error && error.message === "cloudflared_config_target_invalid") throw new Error("cloudflared_tunnel_target_invalid", { cause: error });
			throw error;
		}
		this.settingsValue = settings;
		this.errorCode = void 0;
		return this.status();
	}
	/** Forget a named tunnel and its connector token. */
	async purge() {
		await removeManagedTree(this.ownedRoot, this.settingsFile, "cloudflared");
		this.settingsValue = Object.freeze({
			version: 1,
			mode: "quick"
		});
		this.errorCode = void 0;
		return this.status();
	}
};
//#endregion
//#region src/account-server.ts
const PROBE_TIMEOUT_MS = 2500;
const PROBE_CACHE_MS = 15e3;
const REQUEST_TIMEOUT_MS$1 = 2e4;
const CA_DIRECTORY = "account-ca";
function isLoopbackHost(host) {
	const value = host.trim().toLowerCase();
	return value === "localhost" || value === "127.0.0.1" || value === "::1" || value === "[::1]" || value.endsWith(".localhost");
}
/** Split a candidate list into phone-reachable-first ordering, keeping TLS ahead of plaintext. */
function orderAccountEndpoints(urls) {
	const seen = /* @__PURE__ */ new Set();
	const endpoints = [];
	for (const raw of urls) {
		let parsed;
		try {
			parsed = new URL(raw);
		} catch {
			continue;
		}
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
		const origin = parsed.origin;
		if (seen.has(origin)) continue;
		seen.add(origin);
		const loopback = isLoopbackHost(parsed.hostname);
		endpoints.push({
			url: origin,
			host: parsed.hostname,
			loopback,
			phoneReachable: !loopback
		});
	}
	const rank = (endpoint) => {
		const https = endpoint.url.startsWith("https:") ? 0 : 1;
		return (endpoint.phoneReachable ? 0 : 2) + https;
	};
	return endpoints.sort((a, b) => rank(a) - rank(b));
}
function accountCaDirectory(stateFile) {
	return join(dirname(stateFile), "tls", CA_DIRECTORY);
}
function caIdFor(pem) {
	return createHash("sha256").update(pem).digest("hex").slice(0, 16);
}
/** Parse and validate one PEM certificate; returns the normalized PEM. */
function normalizeCaPem(input) {
	const trimmed = input.trim();
	if (trimmed === "" || !trimmed.includes("BEGIN CERTIFICATE")) throw new Error("account_ca_invalid");
	const pem = `${trimmed}\n`;
	let certificate;
	try {
		certificate = new X509Certificate(pem);
	} catch {
		throw new Error("account_ca_invalid");
	}
	return {
		pem,
		fingerprint: certificate.fingerprint256.replaceAll(":", "").toLowerCase()
	};
}
async function listAccountCa(stateFile) {
	const directory = accountCaDirectory(stateFile);
	let names;
	try {
		names = await readdir(directory);
	} catch {
		return [];
	}
	const entries = [];
	for (const name of names.filter((value) => value.endsWith(".json")).sort()) try {
		const raw = JSON.parse(await readFile(join(directory, name), "utf8"));
		if (typeof raw.pem !== "string" || typeof raw.fingerprint !== "string") continue;
		entries.push({
			id: typeof raw.id === "string" ? raw.id : name.slice(0, -5),
			label: typeof raw.label === "string" && raw.label !== "" ? raw.label : "自定义 CA",
			fingerprint: raw.fingerprint,
			createdAt: typeof raw.createdAt === "number" ? raw.createdAt : 0,
			pem: raw.pem
		});
	} catch {}
	return entries;
}
async function importAccountCa(stateFile, input, label) {
	const { pem, fingerprint } = normalizeCaPem(input);
	const id = caIdFor(pem);
	const directory = accountCaDirectory(stateFile);
	await mkdir(directory, {
		recursive: true,
		mode: 448
	});
	const entry = {
		id,
		label: (label ?? "").trim().slice(0, 60) || "自定义 CA",
		fingerprint,
		createdAt: Date.now(),
		pem
	};
	await writeFile(join(directory, `${id}.json`), JSON.stringify(entry), { mode: 384 });
	return entry;
}
async function removeAccountCa(stateFile, id) {
	if (!/^[a-f0-9]{8,64}$/.test(id)) return false;
	try {
		await rm(join(accountCaDirectory(stateFile), `${id}.json`));
		return true;
	} catch {
		return false;
	}
}
async function accountCaPemBundle(stateFile) {
	return (await listAccountCa(stateFile)).map((entry) => entry.pem);
}
/** HTTPS agent carrying every imported CA; undefined when the store is empty. */
async function accountHttpsAgent(stateFile) {
	const bundle = await accountCaPemBundle(stateFile);
	if (bundle.length === 0) return void 0;
	return new Agent({
		ca: [...bundle],
		keepAlive: true,
		maxSockets: 8
	});
}
/** One JSON/HTTP round trip that honors the imported CA bundle and a hard timeout. */
async function accountRequest(stateFile, url, init, timeoutMs = REQUEST_TIMEOUT_MS$1) {
	const target = new URL(url);
	const agent = target.protocol === "https:" ? await accountHttpsAgent(stateFile) : void 0;
	const body = init.body ?? "";
	const options = {
		method: init.method ?? "GET",
		headers: {
			accept: "application/json",
			...body === "" ? {} : {
				"content-type": "application/json",
				"content-length": String(Buffer.byteLength(body))
			},
			...init.headers ?? {}
		},
		timeout: timeoutMs,
		...agent === void 0 ? {} : { agent }
	};
	return await new Promise((resolve, reject) => {
		const request$2 = (target.protocol === "https:" ? request$1 : request)(target, options, (response) => {
			const chunks = [];
			let size = 0;
			response.on("data", (chunk) => {
				size += chunk.length;
				if (size > 1048576) {
					request$2.destroy(/* @__PURE__ */ new Error("account_response_too_large"));
					return;
				}
				chunks.push(chunk);
			});
			response.on("end", () => {
				resolve({
					status: response.statusCode ?? 0,
					text: Buffer.concat(chunks).toString("utf8")
				});
			});
			response.on("error", reject);
		});
		request$2.on("timeout", () => request$2.destroy(Object.assign(/* @__PURE__ */ new Error("account_timeout"), { code: "ETIMEDOUT" })));
		request$2.on("error", reject);
		if (body !== "") request$2.write(body);
		request$2.end();
	});
}
function isTlsTrustError(error) {
	const code = typeof error === "object" && error !== null ? String(error.code ?? "") : "";
	return code === "DEPTH_ZERO_SELF_SIGNED_CERT" || code === "SELF_SIGNED_CERT_IN_CHAIN" || code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE" || code === "UNABLE_TO_GET_ISSUER_CERT" || code === "UNABLE_TO_GET_ISSUER_CERT_LOCALLY" || code === "CERT_HAS_EXPIRED" || code === "ERR_TLS_CERT_ALTNAME_INVALID" || code === "CERT_UNTRUSTED";
}
function accountNetworkErrorCode(error) {
	const code = typeof error === "object" && error !== null ? String(error.code ?? "") : "";
	return code === "" ? "network_error" : code;
}
const probeCache = /* @__PURE__ */ new Map();
/** Probe one endpoint; any HTTP answer counts as reachable, TLS failures are distinguished. */
async function probeEndpoint(stateFile, endpoint) {
	const started = Date.now();
	try {
		const result = await accountRequest(stateFile, `${endpoint.url}/healthz`, { method: "GET" }, PROBE_TIMEOUT_MS);
		return {
			...endpoint,
			reachable: true,
			latencyMs: Math.max(1, Date.now() - started),
			tlsTrusted: true,
			detail: `HTTP ${result.status}`
		};
	} catch (error) {
		return {
			...endpoint,
			reachable: false,
			tlsTrusted: !isTlsTrustError(error),
			detail: isTlsTrustError(error) ? "tls_untrusted" : accountNetworkErrorCode(error)
		};
	}
}
async function probeAccountEndpoints(stateFile, urls, options = {}) {
	const endpoints = orderAccountEndpoints(urls);
	const cacheKey = `${stateFile}:${endpoints.map((endpoint) => endpoint.url).join("|")}`;
	const cached = probeCache.get(cacheKey);
	if (options.force !== true && cached !== void 0 && cached.expiresAt > Date.now()) return cached.probes;
	const probes = await Promise.all(endpoints.map((endpoint) => probeEndpoint(stateFile, endpoint)));
	probeCache.set(cacheKey, {
		expiresAt: Date.now() + PROBE_CACHE_MS,
		probes
	});
	return probes;
}
function clearAccountProbeCache() {
	probeCache.clear();
}
//#endregion
//#region src/bundled-server-data.ts
const BUNDLED_ENDPOINT_MAGIC = [
	77,
	83,
	84,
	69
];
const BUNDLED_ENDPOINT_KEY_SHARDS = [
	[
		49,
		95,
		198,
		69,
		176,
		138,
		2,
		247,
		69,
		93,
		42,
		236,
		135,
		62,
		67,
		235,
		177,
		65,
		68,
		193,
		34,
		178,
		32,
		69,
		103,
		230,
		38,
		235,
		241,
		46,
		173,
		3
	],
	[
		241,
		234,
		128,
		183,
		95,
		86,
		22,
		202,
		172,
		129,
		101,
		213,
		230,
		62,
		230,
		148,
		56,
		166,
		250,
		159,
		157,
		121,
		205,
		142,
		191,
		26,
		187,
		25,
		59,
		248,
		208,
		147
	],
	[
		7,
		43,
		168,
		118,
		217,
		101,
		24,
		119,
		208,
		219,
		237,
		119,
		110,
		24,
		20,
		242,
		241,
		67,
		141,
		249,
		122,
		73,
		154,
		4,
		249,
		73,
		92,
		42,
		137,
		137,
		239,
		43
	]
];
//#endregion
//#region src/bundled-server.ts
/**
* Trusted account-server endpoints shipped inside the Host plugin.
*
* The package contains an authenticated binary blob plus numeric XOR key
* shares. No cleartext address, base64 blob or ready-to-use key appears in the
* repository or the UI. Decryption happens only when the Host needs an origin.
*/
const AAD = Buffer.from("metasteer-host-endpoint:v1");
const HEADER_BYTES = 8;
const ENDPOINT_FILE = fileURLToPath(new URL("../assets/server/endpoint.bin", import.meta.url));
/** Return the packaged endpoint list, with an explicit development override. */
function bundledAccountServerUrls() {
	const override = process.env.MST_SERVER_URL?.trim() ?? "";
	if (override !== "") return [validateEndpoint(override)];
	return readBundledAccountServerUrls();
}
/** Decrypt, authenticate and validate endpoints from the numeric binary package. */
function readBundledAccountServerUrls() {
	let plaintext;
	try {
		const binary = readFileSync(ENDPOINT_FILE);
		if (binary.byteLength <= 36) throw new Error("too_short");
		for (let index = 0; index < BUNDLED_ENDPOINT_MAGIC.length; index += 1) if (binary[index] !== BUNDLED_ENDPOINT_MAGIC[index]) throw new Error("magic_mismatch");
		if (binary[4] !== 1) throw new Error("version_mismatch");
		const key = keyFromShards();
		const iv = binary.subarray(HEADER_BYTES, 20);
		const tag = binary.subarray(20, 36);
		const ciphertext = binary.subarray(36);
		const decipher = createDecipheriv("aes-256-gcm", key, iv);
		decipher.setAAD(AAD);
		decipher.setAuthTag(tag);
		plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
	} catch {
		throw new Error("bundled_server_endpoint_corrupt");
	}
	let parsed;
	try {
		parsed = JSON.parse(plaintext);
	} catch {
		throw new Error("bundled_server_endpoint_corrupt");
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("bundled_server_endpoint_corrupt");
	const record = parsed;
	if (record.version !== 1 || !Array.isArray(record.urls) || record.urls.length === 0) throw new Error("bundled_server_endpoint_corrupt");
	const urls = record.urls.map((value) => {
		if (typeof value !== "string") throw new Error("bundled_server_endpoint_corrupt");
		return validateEndpoint(value);
	});
	return Object.freeze(Array.from(new Set(urls)));
}
function keyFromShards() {
	if (BUNDLED_ENDPOINT_KEY_SHARDS.length < 2) throw new Error("shards_missing");
	const key = Buffer.alloc(32);
	for (const shard of BUNDLED_ENDPOINT_KEY_SHARDS) {
		if (shard.length !== 32) throw new Error("shard_size");
		for (let index = 0; index < 32; index += 1) key[index] = key[index] ^ shard[index];
	}
	return key;
}
function validateEndpoint(value) {
	let parsed;
	try {
		parsed = new URL(value);
	} catch {
		throw new Error("bundled_server_endpoint_invalid");
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("bundled_server_endpoint_invalid");
	if (parsed.username !== "" || parsed.password !== "" || parsed.search !== "" || parsed.hash !== "") throw new Error("bundled_server_endpoint_invalid");
	return parsed.origin;
}
//#endregion
//#region src/metasteer-account.ts
var MetasteerAccountError = class extends Error {
	code;
	status;
	constructor(code, message, status) {
		super(message);
		this.code = code;
		this.status = status;
		this.name = "MetasteerAccountError";
	}
};
/** One-time QR login plus durable account/Host credentials. */
var MetasteerAccountManager = class {
	state;
	pending;
	link;
	refreshing;
	stateFile;
	instanceId;
	displayHostName;
	platform;
	version;
	accountServerUrls;
	lastProbe;
	refreshTimer;
	lastRefreshAttemptAt = 0;
	lastRefreshFailureAt = 0;
	closed = false;
	localOrigin;
	upstreamAuthenticatedUrl;
	mobileGateway;
	hostAccess = DEFAULT_HOST_ACCESS;
	constructor(options) {
		this.stateFile = options.stateFile;
		this.instanceId = options.instanceId;
		this.displayHostName = sanitizeHostName(options.hostName ?? hostname());
		this.platform = options.platform ?? process.platform;
		this.version = options.version ?? "0.0.1";
		this.localOrigin = options.localOrigin;
		this.upstreamAuthenticatedUrl = options.upstreamAuthenticatedUrl;
		this.mobileGateway = options.mobileGateway;
		const configured = options.serverUrls ?? (options.serverUrl === void 0 ? void 0 : [options.serverUrl]);
		this.accountServerUrls = configured === void 0 ? bundledAccountServerUrls() : configured;
	}
	/** 远程访问开关变化时实时上报服务端，供客户端识别授权状态并拒绝/放行 P2P 会话。 */
	setRemoteAccess(status) {
		this.hostAccess = status;
		this.link?.setHostAccess(status);
	}
	async initialize() {
		this.closed = false;
		this.state = await readAccountState(this.stateFile);
		if (this.state !== void 0) {
			const host = this.state.host;
			if (host !== void 0 && (host.version !== this.version || host.platform !== this.platform)) {
				this.state = {
					...this.state,
					host: {
						...host,
						version: this.version,
						platform: this.platform
					},
					savedAt: Date.now()
				};
				await this.save(this.state).catch(() => void 0);
			}
			this.startLink();
			this.startRefreshMaintenance();
			this.refreshIfExpiring().catch(() => void 0);
		}
	}
	async close() {
		this.closed = true;
		if (this.refreshTimer !== void 0) {
			clearInterval(this.refreshTimer);
			this.refreshTimer = void 0;
		}
		this.link?.close();
		this.link = void 0;
	}
	/**
	* Keep the Host account token fresh even when the settings panel is closed.
	* Tokens are short-lived; without this timer an idle Host would let the access
	* token expire and then fail its next refresh during a network hiccup.
	*/
	startRefreshMaintenance() {
		if (this.refreshTimer !== void 0) clearInterval(this.refreshTimer);
		this.refreshTimer = setInterval(() => {
			if (this.closed || this.state === void 0) return;
			this.refreshIfExpiring().catch(() => void 0);
		}, 3e4);
		this.refreshTimer.unref?.();
	}
	/** Restart the link after a refresh that delivered a new Host token or WS URL. */
	linkParametersChanged(previous, next) {
		return previous.hostToken !== next.hostToken || previous.wsUrl !== next.wsUrl || previous.host?.id !== next.host?.id;
	}
	/** Begin a QR login. The endpoint comes only from the encrypted package. */
	async start() {
		const probes = await probeAccountEndpoints(this.stateFile, this.accountServerUrls, { force: true });
		const candidates = [...probes.filter((probe) => probe.reachable), ...probes.filter((probe) => !probe.reachable)];
		let serverUrl;
		let chosen;
		let data;
		let lastError;
		for (const probe of candidates) try {
			const normalized = normalizeServerUrl(probe.url);
			data = await requestJSON(this.stateFile, normalized, "/api/v1/auth/device/start", {
				method: "POST",
				body: JSON.stringify({
					clientName: "DSH Host",
					platform: this.platform,
					version: this.version,
					instanceId: this.instanceId,
					hostName: this.displayHostName
				})
			});
			serverUrl = normalized;
			chosen = probe;
			break;
		} catch (error) {
			lastError = error;
			if (error instanceof MetasteerAccountError && error.status >= 400 && error.status < 500) throw error;
		}
		if (serverUrl === void 0 || data === void 0 || chosen === void 0) {
			if (lastError instanceof MetasteerAccountError) throw lastError;
			const first = probes[0];
			throw new MetasteerAccountError("network_error", first === void 0 ? "没有配置账号服务端地址" : `无法连接账号服务端 ${first.url}`, 0);
		}
		this.lastProbe = chosen;
		const expiresAt = Date.now() + Math.max(60, data.expiresIn) * 1e3;
		this.pending = {
			serverUrl,
			phoneReachable: chosen.phoneReachable,
			tlsTrusted: chosen.tlsTrusted !== false,
			deviceCode: data.deviceCode,
			userCode: data.userCode,
			verificationUri: data.verificationUri,
			verificationUriComplete: data.verificationUriComplete,
			qrPayload: data.qrPayload ?? data.verificationUriComplete,
			expiresAt,
			interval: Math.max(2, data.interval ?? 4)
		};
		return this.view("pending");
	}
	/** Poll after the phone approves. Returns pending until the code is approved. */
	async poll() {
		const pending = this.pending;
		if (pending === void 0) return this.view("disconnected");
		if (Date.now() >= pending.expiresAt) try {
			await this.start();
			return this.view("pending");
		} catch {
			this.pending = void 0;
			return this.view("expired", "二维码已过期，请重新生成");
		}
		try {
			const data = await requestJSON(this.stateFile, pending.serverUrl, "/api/v1/auth/device/token", {
				method: "POST",
				body: JSON.stringify({ deviceCode: pending.deviceCode })
			});
			const state = {
				version: 1,
				serverUrl: pending.serverUrl,
				accessToken: data.accessToken,
				refreshToken: data.refreshToken,
				accessExpiresAt: Date.now() + Math.max(60, data.expiresIn) * 1e3,
				user: normalizeUser(data.user),
				...data.host === void 0 ? {} : { host: normalizeHost(data.host) },
				...data.hostToken === void 0 ? {} : { hostToken: data.hostToken },
				...data.wsUrl === void 0 ? {} : { wsUrl: data.wsUrl },
				...data.protocol === void 0 ? {} : { protocol: data.protocol },
				...data.iceServers === void 0 ? {} : { iceServers: data.iceServers },
				...data.p2p === void 0 ? {} : { p2p: data.p2p },
				savedAt: Date.now()
			};
			this.pending = void 0;
			await this.save(state);
			this.startRefreshMaintenance();
			this.startLink();
			const view = this.view("connected");
			return data.hostError === void 0 ? view : {
				...view,
				error: data.hostError
			};
		} catch (error) {
			if (error instanceof MetasteerAccountError && error.code === "authorization_pending") return this.view("pending");
			if (error instanceof MetasteerAccountError && error.code === "slow_down") return this.view("pending");
			if (error instanceof MetasteerAccountError && error.code === "access_denied") {
				this.pending = void 0;
				return this.view("disconnected", "手机端拒绝了本次登录");
			}
			if (error instanceof MetasteerAccountError && error.code === "expired_token") {
				this.pending = void 0;
				return this.view("expired", "二维码已过期，请重新生成");
			}
			if (error instanceof MetasteerAccountError && (error.code === "network_error" || isTlsTrustError(error))) return {
				...this.view("pending"),
				warning: "network_transient"
			};
			throw error;
		}
	}
	/** Live endpoint reachability, used by the account page’s “服务端” strip. */
	async serverStatus() {
		const probes = await probeAccountEndpoints(this.stateFile, this.accountServerUrls, { force: true });
		if (this.pending !== void 0) this.lastProbe = probes.find((probe) => probe.url === this.pending?.serverUrl) ?? this.lastProbe;
		return probes;
	}
	async status() {
		if (this.state !== void 0) await this.refreshIfExpiring().catch(() => void 0);
		if (this.pending !== void 0 && this.state === void 0) return this.view("pending");
		return this.view(this.state === void 0 ? "disconnected" : "connected");
	}
	async logout() {
		const state = this.state;
		this.pending = void 0;
		if (this.refreshTimer !== void 0) {
			clearInterval(this.refreshTimer);
			this.refreshTimer = void 0;
		}
		this.link?.close();
		this.link = void 0;
		this.state = void 0;
		await rm(this.stateFile, { force: true }).catch(() => void 0);
		if (state !== void 0) await requestJSON(this.stateFile, state.serverUrl, "/api/v1/auth/logout", {
			method: "POST",
			body: JSON.stringify({ refreshToken: state.refreshToken })
		}).catch(() => void 0);
		return this.view("disconnected");
	}
	/** Abandon a QR login locally. The one-time code still expires on the server. */
	/** Abort the current QR grant locally and invalidate it on the server. */
	async cancel() {
		const pending = this.pending;
		this.pending = void 0;
		if (pending !== void 0) await requestJSON(this.stateFile, pending.serverUrl, "/api/v1/auth/device/cancel", {
			method: "POST",
			body: JSON.stringify({ deviceCode: pending.deviceCode })
		}).catch(() => void 0);
		return this.view(this.state === void 0 ? "disconnected" : "connected");
	}
	view(status, error) {
		const state = this.state;
		if (state === void 0) {
			const pending = this.pending;
			return {
				status,
				hostOnline: false,
				connection: {
					online: false,
					sessions: 0,
					relaySessions: 0
				},
				...pending === void 0 ? {} : {
					userCode: pending.userCode,
					verificationUri: pending.verificationUri,
					verificationUriComplete: pending.verificationUriComplete,
					qrPayload: pending.qrPayload,
					expiresAt: pending.expiresAt,
					remainingMs: Math.max(0, pending.expiresAt - Date.now()),
					server: {
						phoneReachable: pending.phoneReachable,
						tlsTrusted: pending.tlsTrusted,
						...this.lastProbe?.latencyMs === void 0 ? {} : { latencyMs: this.lastProbe.latencyMs }
					},
					...pending.phoneReachable ? {} : { warning: "server_local_only" }
				},
				...error === void 0 ? {} : { error }
			};
		}
		return {
			status,
			user: state.user,
			...state.host === void 0 ? {} : { host: {
				...state.host,
				online: this.link?.online() ?? false,
				status: this.link?.online() === true ? "online" : "offline"
			} },
			hostOnline: this.link?.online() ?? false,
			connection: this.link?.stats() ?? {
				online: false,
				sessions: 0,
				relaySessions: 0
			},
			...state.p2p === void 0 ? {} : { p2p: state.p2p },
			expiresAt: state.accessExpiresAt,
			remainingMs: Math.max(0, state.accessExpiresAt - Date.now()),
			...error === void 0 ? {} : { error }
		};
	}
	startLink() {
		this.link?.close();
		const state = this.state;
		if (state?.host === void 0 || state.hostToken === void 0 || state.wsUrl === void 0) {
			this.link = void 0;
			return;
		}
		this.link = new MetasteerHostLink({
			wsUrl: state.wsUrl,
			hostId: state.host.id,
			hostToken: state.hostToken,
			...state.iceServers === void 0 ? {} : { iceServers: state.iceServers },
			...this.localOrigin === void 0 ? {} : { localOrigin: this.localOrigin },
			...this.mobileGateway === void 0 ? {} : { mobileGateway: this.mobileGateway },
			remoteAccess: () => this.hostAccess,
			upstreamAuthenticatedUrl: () => typeof this.upstreamAuthenticatedUrl === "function" ? this.upstreamAuthenticatedUrl() : this.upstreamAuthenticatedUrl
		});
		this.link.start();
	}
	async refreshIfExpiring() {
		const state = this.state;
		if (state === void 0) return void 0;
		if (state.accessExpiresAt > Date.now() + 3e5) return state;
		if (this.refreshing !== void 0) return this.refreshing;
		const now = Date.now();
		if (this.lastRefreshFailureAt > 0 && now - this.lastRefreshFailureAt < 1e4) return state;
		this.lastRefreshAttemptAt = now;
		this.refreshing = (async () => {
			try {
				const data = await requestJSON(this.stateFile, state.serverUrl, "/api/v1/auth/refresh", {
					method: "POST",
					body: JSON.stringify({ refreshToken: state.refreshToken })
				});
				const next = {
					...state,
					accessToken: data.accessToken,
					refreshToken: data.refreshToken,
					accessExpiresAt: Date.now() + Math.max(60, data.expiresIn) * 1e3,
					user: normalizeUser(data.user),
					...data.host === void 0 ? {} : { host: normalizeHost(data.host) },
					...data.hostToken === void 0 ? {} : { hostToken: data.hostToken },
					...data.wsUrl === void 0 ? {} : { wsUrl: data.wsUrl },
					...data.protocol === void 0 ? {} : { protocol: data.protocol },
					...data.iceServers === void 0 ? {} : { iceServers: data.iceServers },
					...data.p2p === void 0 ? {} : { p2p: data.p2p },
					savedAt: Date.now()
				};
				this.lastRefreshFailureAt = 0;
				await this.save(next);
				if (this.state !== void 0 && this.state === next && this.linkParametersChanged(state, next)) this.startLink();
				return next;
			} catch (error) {
				if (!(error instanceof MetasteerAccountError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429)) {
					this.lastRefreshFailureAt = Date.now();
					return state;
				}
				this.state = void 0;
				this.lastRefreshFailureAt = 0;
				this.link?.close();
				this.link = void 0;
				await rm(this.stateFile, { force: true }).catch(() => void 0);
				throw error;
			} finally {
				this.refreshing = void 0;
			}
		})();
		return this.refreshing;
	}
	async save(state) {
		this.state = state;
		await mkdir(dirname(this.stateFile), {
			recursive: true,
			mode: 448
		});
		const temp = join(dirname(this.stateFile), `.${Date.now().toString(36)}.${Math.random().toString(36).slice(2)}.tmp`);
		await writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, {
			encoding: "utf8",
			mode: 384
		});
		await restrictPrivateFile(temp);
		await rename(temp, this.stateFile);
		await restrictPrivateFile(this.stateFile);
	}
};
const RELAY_CHUNK_FEATURE = "chunk-v1";
/** 单个分片原始字节数；外层两次 Base64 后仍明显低于服务端 8MiB 读取上限。 */
const RELAY_CHUNK_SIZE = 524288;
/** 每个传输窗口允许的在途分片数，配合 ACK 为慢网络提供背压。 */
const RELAY_CHUNK_WINDOW = 8;
const RELAY_CHUNK_ACK_TIMEOUT_MS = 3e4;
const RELAY_CHUNK_MAX_TOTAL = 32768;
const RELAY_CHUNK_MAX_INCOMING_TRANSFERS = 16;
const DEFAULT_HOST_ACCESS = {
	authorized: false,
	ready: false,
	provider: ""
};
/** Minimal Host WebSocket link: presence, reconnect and WebRTC per-session bridge. */
var MetasteerHostLink = class {
	options;
	socket;
	heartbeat;
	reconnectTimer;
	closed = false;
	isOnline = false;
	reconnectAttempt = 0;
	lastInboundAt = 0;
	peers = /* @__PURE__ */ new Map();
	upstreamCookie;
	upstreamCookieAt = 0;
	hostAccess;
	constructor(options) {
		this.options = options;
	}
	/** 本地远程开关变化时立即推送 host.status；未连接时只记录，连上后自动补发。 */
	setHostAccess(status) {
		this.hostAccess = status;
		this.sendHostStatus();
	}
	sendHostStatus() {
		if (this.socket === void 0 || this.socket.readyState !== WebSocket.OPEN) return;
		const status = this.hostAccess ?? this.options.remoteAccess?.() ?? DEFAULT_HOST_ACCESS;
		try {
			this.socket.send(JSON.stringify({
				type: "host.status",
				remoteAuthorized: status.authorized === true,
				remoteReady: status.ready === true,
				remoteProvider: status.provider,
				at: (/* @__PURE__ */ new Date()).toISOString()
			}));
		} catch {}
	}
	online() {
		return this.isOnline;
	}
	/** Live presence plus per-session transport, without exposing peer identifiers. */
	stats() {
		let relaySessions = 0;
		for (const peer of this.peers.values()) if (peer.relay) relaySessions += 1;
		return {
			online: this.isOnline,
			sessions: this.peers.size,
			relaySessions
		};
	}
	start() {
		this.closed = false;
		this.connect();
	}
	close() {
		this.closed = true;
		if (this.heartbeat !== void 0) clearInterval(this.heartbeat);
		this.heartbeat = void 0;
		if (this.reconnectTimer !== void 0) clearTimeout(this.reconnectTimer);
		this.reconnectTimer = void 0;
		this.isOnline = false;
		for (const peer of this.peers.values()) this.closePeer(peer);
		this.peers.clear();
		try {
			this.socket?.close(1e3, "host plugin closed");
		} catch {}
		this.socket = void 0;
	}
	connect() {
		if (this.closed) return;
		const url = new URL(this.options.wsUrl);
		url.searchParams.set("hostId", this.options.hostId);
		const socket = new WebSocket(url, {
			headers: {
				authorization: `Bearer ${this.options.hostToken}`,
				"x-metasteer-host-id": this.options.hostId
			},
			handshakeTimeout: 15e3,
			perMessageDeflate: false,
			followRedirects: true,
			autoPong: true
		});
		this.socket = socket;
		socket.on("open", () => {
			this.isOnline = true;
			this.reconnectAttempt = 0;
			this.lastInboundAt = Date.now();
			this.sendHostStatus();
			if (this.heartbeat !== void 0) clearInterval(this.heartbeat);
			this.heartbeat = setInterval(() => {
				if (socket.readyState !== WebSocket.OPEN) return;
				if (Date.now() - this.lastInboundAt > 9e4) {
					try {
						socket.terminate();
					} catch {}
					return;
				}
				this.sendHostStatus();
				try {
					socket.send(JSON.stringify({
						type: "ping",
						at: (/* @__PURE__ */ new Date()).toISOString()
					}));
				} catch {}
			}, 3e4);
		});
		socket.on("pong", () => {
			this.lastInboundAt = Date.now();
		});
		socket.on("message", (raw) => {
			this.lastInboundAt = Date.now();
			let message;
			try {
				message = JSON.parse(raw.toString());
			} catch {
				return;
			}
			if (typeof message !== "object" || message === null) return;
			this.onSignal(message);
		});
		let finished = false;
		const finish = () => {
			if (finished) return;
			finished = true;
			this.isOnline = false;
			if (this.heartbeat !== void 0) clearInterval(this.heartbeat);
			this.heartbeat = void 0;
			for (const peer of this.peers.values()) this.closePeer(peer);
			this.peers.clear();
			if (this.socket === socket) this.socket = void 0;
			try {
				socket.terminate();
			} catch {}
			if (!this.closed && this.reconnectTimer === void 0) {
				const delay = Math.min(1e3 * 2 ** Math.min(this.reconnectAttempt, 4), 15e3);
				this.reconnectAttempt += 1;
				this.reconnectTimer = setTimeout(() => {
					this.reconnectTimer = void 0;
					this.connect();
				}, Math.round(delay * (.85 + Math.random() * .3)));
			}
		};
		socket.on("close", finish);
		socket.on("error", finish);
		socket.on("unexpected-response", (_request, response) => {
			try {
				response.resume();
			} catch {}
			finish();
		});
	}
	signalQueue = Promise.resolve();
	onSignal(message) {
		const next = this.signalQueue.then(() => this.handleSignal(message)).catch(() => void 0);
		this.signalQueue = next;
		return next;
	}
	async handleSignal(message) {
		const type = typeof message.type === "string" ? message.type : "";
		const sessionId = typeof message.sessionId === "string" ? message.sessionId : "";
		if (sessionId === "") return;
		if (type === "session.invite" || type === "offer" || type === "candidate" || type === "relay") {
			if (!this.peers.has(sessionId)) this.peers.set(sessionId, {
				id: sessionId,
				pc: void 0,
				localWs: void 0,
				wsId: void 0,
				wsPending: [],
				pendingCandidates: [],
				relay: false,
				chunking: false,
				outbox: [],
				outboxRunning: false,
				chunkTransfer: void 0,
				incomingChunks: /* @__PURE__ */ new Map(),
				transferSeq: 0,
				closed: false
			});
		}
		if (type === "session.invite") return;
		if (type === "relay") {
			const peer = this.peers.get(sessionId);
			if (peer === void 0 || typeof message.data !== "string") return;
			peer.relay = true;
			let frame;
			try {
				frame = JSON.parse(Buffer.from(message.data, "base64").toString("utf8"));
			} catch {
				return;
			}
			if (typeof frame === "object" && frame !== null) await this.handleFrame(peer, frame);
			return;
		}
		if (type === "offer") {
			await this.handleOffer(sessionId, message.sdp);
			return;
		}
		if (type === "candidate") {
			const peer = this.peers.get(sessionId);
			if (message.candidate === void 0) return;
			if (peer === void 0) return;
			if (peer.pc === void 0) {
				peer.pendingCandidates.push(message.candidate);
				return;
			}
			await peer.pc.addIceCandidate(message.candidate).catch(() => void 0);
			return;
		}
		if (type === "bye" || type === "session.close") {
			const peer = this.peers.get(sessionId);
			if (peer !== void 0) {
				this.closePeer(peer);
				this.peers.delete(sessionId);
			}
			return;
		}
	}
	async handleOffer(sessionId, rawSdp) {
		const remote = parseOffer(rawSdp);
		if (remote === void 0) {
			this.send({
				type: "error",
				sessionId,
				message: "invalid_offer"
			});
			return;
		}
		const existing = this.peers.get(sessionId);
		const earlyCandidates = existing?.pendingCandidates ?? [];
		if (existing !== void 0) {
			this.closePeer(existing);
			this.peers.delete(sessionId);
		}
		if (this.options.localOrigin === void 0) {
			this.send({
				type: "error",
				sessionId,
				message: "local_origin_unconfigured"
			});
			return;
		}
		let RTCPeerConnection;
		try {
			({RTCPeerConnection} = await import("werift"));
		} catch {
			this.send({
				type: "error",
				sessionId,
				message: "webrtc_runtime_missing"
			});
			return;
		}
		const pc = new RTCPeerConnection({ iceServers: normalizeIceServers(this.options.iceServers) });
		const session = {
			id: sessionId,
			pc,
			localWs: void 0,
			wsId: void 0,
			wsPending: [],
			pendingCandidates: earlyCandidates,
			relay: false,
			chunking: false,
			outbox: [],
			outboxRunning: false,
			chunkTransfer: void 0,
			incomingChunks: /* @__PURE__ */ new Map(),
			transferSeq: 0,
			closed: false
		};
		this.peers.set(sessionId, session);
		pc.onIceCandidate.subscribe((candidate) => {
			if (candidate === void 0) return;
			this.send({
				type: "candidate",
				sessionId,
				candidate: candidate.toJSON()
			});
		});
		pc.connectionStateChange.subscribe((state) => {
			if (state === "failed" || state === "closed") this.send({
				type: "error",
				sessionId,
				message: `webrtc_${state}`
			});
		});
		const channel = pc.createDataChannel("metasteer", { ordered: true });
		this.attachDataChannel(session, channel);
		pc.onDataChannel.subscribe((remoteChannel) => this.attachDataChannel(session, remoteChannel));
		try {
			await pc.setRemoteDescription(remote);
			for (const candidate of session.pendingCandidates.splice(0)) await pc.addIceCandidate(candidate).catch(() => void 0);
			const answer = await pc.createAnswer();
			await pc.setLocalDescription(answer);
			this.send({
				type: "answer",
				sessionId,
				sdp: {
					type: "answer",
					sdp: answer.sdp
				}
			});
		} catch (error) {
			this.send({
				type: "error",
				sessionId,
				message: error instanceof Error ? error.message : "offer_failed"
			});
			this.closePeer(session);
			this.peers.delete(sessionId);
		}
	}
	attachDataChannel(session, channel) {
		session.dc = channel;
		session.relay = false;
		channel.onopen = () => {
			this.send({
				type: "connected",
				sessionId: session.id
			});
		};
		channel.onMessage.subscribe((message) => {
			const text = typeof message === "string" ? message : message.toString("utf8");
			let value;
			try {
				value = JSON.parse(text);
			} catch {
				this.sendData(session, {
					type: "error",
					message: "invalid_frame"
				});
				return;
			}
			if (typeof value !== "object" || value === null) return;
			this.handleFrame(session, value);
		});
		channel.onclose = () => {
			this.closePeer(session);
			this.peers.delete(session.id);
		};
	}
	async handleFrame(session, frame) {
		const type = typeof frame.type === "string" ? frame.type : "";
		if (type === "hello") {
			session.chunking = true;
			this.sendControl(session, {
				type: "hello",
				features: [RELAY_CHUNK_FEATURE]
			});
			return;
		}
		if (type === "chunk.ack") {
			this.onChunkAck(session, frame);
			return;
		}
		if (type === "chunk") {
			this.onChunk(session, frame);
			return;
		}
		if (type === "ping") {
			this.sendControl(session, {
				type: "pong",
				at: (/* @__PURE__ */ new Date()).toISOString()
			});
			return;
		}
		if (type === "http.request") {
			this.handleHttpFrame(session, frame);
			return;
		}
		if (type === "ws.open") {
			await this.handleWsOpen(session, frame);
			return;
		}
		if (type === "ws.message") {
			const id = typeof frame.id === "string" ? frame.id : "";
			if (session.wsId !== id) {
				this.sendData(session, {
					type: "error",
					message: "ws_not_open"
				});
				return;
			}
			if (session.localWs?.readyState === WebSocket.OPEN) this.sendLocalWsFrame(session, frame);
			else if (session.wsPending.length < 64) session.wsPending.push(frame);
			return;
		}
		if (type === "ws.close") {
			const id = typeof frame.id === "string" ? frame.id : "";
			if (session.wsId !== id) return;
			session.wsPending = [];
			session.localWs?.close(1e3, "client closed");
			session.localWs = void 0;
			session.wsId = void 0;
		}
	}
	remoteAccessBlocked() {
		const status = this.hostAccess ?? this.options.remoteAccess?.();
		return status !== void 0 && status.authorized === false;
	}
	sendRemoteAccessBlocked(session, id) {
		const payload = Buffer.from(JSON.stringify({
			ok: false,
			error: {
				code: "remote_access_disabled",
				message: "电脑端未开启远程访问，请在电脑端打开远程开关后再连接"
			}
		}), "utf8");
		this.sendData(session, {
			type: "http.response",
			id,
			status: 403,
			headers: { "content-type": "application/json; charset=utf-8" },
			bodyBase64: payload.toString("base64")
		});
	}
	async handleHttpFrame(session, frame) {
		const id = typeof frame.id === "string" ? frame.id : "";
		const method = typeof frame.method === "string" ? frame.method.toUpperCase() : "GET";
		const path = typeof frame.path === "string" ? frame.path : "";
		if (id === "" || path === "" || !path.startsWith("/") || path.startsWith("//")) {
			this.sendData(session, {
				type: "http.response",
				id,
				status: 400,
				error: "invalid_path"
			});
			return;
		}
		if (!(/* @__PURE__ */ new Set([
			"GET",
			"HEAD",
			"POST",
			"PUT",
			"PATCH",
			"DELETE",
			"OPTIONS"
		])).has(method)) {
			this.sendData(session, {
				type: "http.response",
				id,
				status: 405,
				error: "method_not_allowed"
			});
			return;
		}
		if (this.remoteAccessBlocked()) {
			this.sendRemoteAccessBlocked(session, id);
			return;
		}
		if (path === "/mobile-access" || path.startsWith("/mobile-access/") || this.options.mobileGateway?.() !== void 0) {
			await this.handleMobileGatewayFrame(session, id, method, path, frame);
			return;
		}
		const origin = this.options.localOrigin;
		if (origin === void 0) {
			this.sendData(session, {
				type: "http.response",
				id,
				status: 503,
				error: "local_origin_unconfigured"
			});
			return;
		}
		const headers = sanitizeRequestHeaders(frame.headers);
		const body = typeof frame.bodyBase64 === "string" && frame.bodyBase64 !== "" ? Buffer.from(frame.bodyBase64, "base64") : void 0;
		const url = new URL(path, origin);
		if (url.origin !== origin) {
			this.sendData(session, {
				type: "http.response",
				id,
				status: 400,
				error: "invalid_origin"
			});
			return;
		}
		try {
			let cookie = await this.getUpstreamCookie();
			let response = await this.fetchLocal(url, method, headers, body, cookie);
			if ((response.status === 401 || response.status === 403) && this.resolveUpstreamAuthenticatedUrl() !== void 0) {
				cookie = await this.getUpstreamCookie(true);
				response = await this.fetchLocal(url, method, headers, body, cookie);
			}
			const buffer = Buffer.from(await response.arrayBuffer());
			this.sendData(session, {
				type: "http.response",
				id,
				status: response.status,
				headers: sanitizeResponseHeaders(response.headers),
				bodyBase64: buffer.toString("base64")
			});
		} catch (error) {
			this.sendData(session, {
				type: "http.response",
				id,
				status: 502,
				error: error instanceof Error ? error.message : "proxy_failed"
			});
		}
	}
	async fetchLocal(url, method, headers, body, cookie) {
		const requestHeaders = new Headers(headers);
		if (cookie !== void 0) requestHeaders.set("cookie", cookie);
		return fetch(url, {
			method,
			headers: requestHeaders,
			...body === void 0 ? {} : { body },
			redirect: "manual",
			signal: AbortSignal.timeout(12e4)
		});
	}
	/**
	* P2P 数据面：把手机发来的 HTTP 帧转给本机移动网关。
	*
	* 必须走网关而不是 DSH 的 loopback origin，因为网关负责原生会话、CSRF、设备撤销
	* 和 `/api` 上游鉴权；直接落到 DSH 会绕过这些检查，既不安全也不完整。
	* 证书只信任本机网关自己签发的 CA，不做 `rejectUnauthorized: false` 之类的降级。
	*/
	async handleMobileGatewayFrame(session, id, method, path, frame) {
		const target = this.options.mobileGateway?.();
		if (target === void 0) {
			this.sendData(session, {
				type: "http.response",
				id,
				status: 503,
				error: "mobile_gateway_unavailable"
			});
			return;
		}
		let ca;
		try {
			ca = await readFile(target.caFile);
		} catch {
			this.sendData(session, {
				type: "http.response",
				id,
				status: 503,
				error: "mobile_gateway_ca_unavailable"
			});
			return;
		}
		const headers = sanitizeRequestHeaders(frame.headers);
		const cookie = readHeaderCaseInsensitive(frame.headers, "cookie");
		if (cookie !== void 0 && cookie.length <= 8192) headers.cookie = cookie;
		headers.origin = target.origin;
		headers["accept-encoding"] = "identity";
		const body = typeof frame.bodyBase64 === "string" && frame.bodyBase64 !== "" ? Buffer.from(frame.bodyBase64, "base64") : void 0;
		if (body !== void 0) headers["content-length"] = String(body.byteLength);
		const url = new URL(path, target.origin);
		try {
			const response = await new Promise((resolve, reject) => {
				const request = request$1(url, {
					method,
					headers,
					ca,
					rejectUnauthorized: true,
					timeout: 12e4
				}, (incoming) => {
					const chunks = [];
					incoming.on("data", (chunk) => {
						chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
					});
					incoming.on("end", () => {
						const responseHeaders = {};
						for (const [name, value] of Object.entries(incoming.headers)) {
							if (value === void 0) continue;
							const lower = name.toLowerCase();
							if ([
								"content-encoding",
								"content-length",
								"transfer-encoding",
								"connection",
								"set-cookie"
							].includes(lower)) continue;
							responseHeaders[lower] = Array.isArray(value) ? value.join(", ") : value;
						}
						resolve({
							status: incoming.statusCode ?? 502,
							headers: responseHeaders,
							body: Buffer.concat(chunks)
						});
					});
				});
				request.on("timeout", () => request.destroy(/* @__PURE__ */ new Error("mobile_gateway_timeout")));
				request.on("error", reject);
				if (body !== void 0 && method !== "HEAD") request.write(body);
				request.end();
			});
			this.sendData(session, {
				type: "http.response",
				id,
				status: response.status,
				headers: response.headers,
				bodyBase64: response.body.toString("base64")
			});
		} catch (error) {
			this.sendData(session, {
				type: "http.response",
				id,
				status: 502,
				error: error instanceof Error ? error.message : "mobile_gateway_failed"
			});
		}
	}
	resolveUpstreamAuthenticatedUrl() {
		const source = this.options.upstreamAuthenticatedUrl;
		return typeof source === "function" ? source() : source;
	}
	async getUpstreamCookie(force = false) {
		const authUrl = this.resolveUpstreamAuthenticatedUrl();
		if (authUrl === void 0) return void 0;
		if (!force && this.upstreamCookie !== void 0 && Date.now() - this.upstreamCookieAt < 6e5) return this.upstreamCookie;
		const response = await fetch(authUrl, {
			redirect: "manual",
			signal: AbortSignal.timeout(2e4)
		});
		const headers = response.headers;
		const pair = ((typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [])[0] ?? response.headers.get("set-cookie") ?? "").split(";", 1)[0]?.trim() ?? "";
		if (pair === "" || pair.length > 4096) return void 0;
		this.upstreamCookie = pair;
		this.upstreamCookieAt = Date.now();
		return pair;
	}
	async handleWsOpen(session, frame) {
		const id = typeof frame.id === "string" ? frame.id : "";
		const path = typeof frame.path === "string" ? frame.path : "";
		if (id === "" || path === "" || !path.startsWith("/") || path.startsWith("//")) {
			this.sendData(session, {
				type: "ws.close",
				id,
				reason: "invalid_path"
			});
			return;
		}
		const gateway = this.options.mobileGateway?.();
		let url;
		let headers;
		let ca;
		if (gateway !== void 0) {
			let gatewayOrigin;
			try {
				gatewayOrigin = new URL(gateway.origin);
			} catch {
				this.sendData(session, {
					type: "ws.close",
					id,
					reason: "mobile_gateway_invalid_origin"
				});
				return;
			}
			url = new URL(path, gatewayOrigin.origin);
			if (url.origin !== gatewayOrigin.origin) {
				this.sendData(session, {
					type: "ws.close",
					id,
					reason: "invalid_origin"
				});
				return;
			}
			url.protocol = "wss:";
			try {
				ca = await readFile(gateway.caFile);
			} catch {
				this.sendData(session, {
					type: "ws.close",
					id,
					reason: "mobile_gateway_ca_unavailable"
				});
				return;
			}
			const rawCookie = readHeaderCaseInsensitive(frame.headers, "cookie");
			if (typeof rawCookie !== "string" || rawCookie.length === 0 || rawCookie.length > 8192) {
				this.sendData(session, {
					type: "ws.close",
					id,
					reason: "missing_session_cookie"
				});
				return;
			}
			headers = sanitizeRequestHeaders(frame.headers);
			for (const name of [
				"cookie",
				"origin",
				"host",
				"upgrade",
				"connection",
				"sec-websocket-key",
				"sec-websocket-version",
				"sec-websocket-extensions",
				"sec-websocket-protocol"
			]) delete headers[name];
			headers.origin = gatewayOrigin.origin;
			headers["sec-fetch-site"] = "same-origin";
			headers.cookie = rawCookie;
		} else {
			const origin = this.options.localOrigin;
			if (origin === void 0) {
				this.sendData(session, {
					type: "ws.close",
					id,
					reason: "invalid_path"
				});
				return;
			}
			url = new URL(path, origin);
			if (url.origin !== origin) {
				this.sendData(session, {
					type: "ws.close",
					id,
					reason: "invalid_origin"
				});
				return;
			}
			url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
			const cookie = await this.getUpstreamCookie().catch(() => void 0);
			headers = {
				Origin: origin.replace(/\/$/, ""),
				"Sec-Fetch-Site": "same-origin"
			};
			if (cookie !== void 0) headers.cookie = cookie;
		}
		session.localWs?.close(1e3, "replaced");
		session.localWs = void 0;
		session.wsId = id;
		session.wsPending = [];
		if (session.wsId !== id) {
			this.sendData(session, {
				type: "ws.close",
				id,
				reason: "superseded"
			});
			return;
		}
		const protocols = Array.isArray(frame.protocols) ? frame.protocols.filter((value) => typeof value === "string") : [];
		const options = { headers };
		if (ca !== void 0) {
			options.ca = ca;
			options.rejectUnauthorized = true;
		}
		let local;
		try {
			local = protocols.length > 0 ? new WebSocket(url, protocols, options) : new WebSocket(url, options);
		} catch (error) {
			if (session.wsId === id) {
				session.wsId = void 0;
				session.wsPending = [];
			}
			this.sendData(session, {
				type: "ws.close",
				id,
				reason: error instanceof Error ? error.message : "ws_connect_failed"
			});
			return;
		}
		session.localWs = local;
		let handshakeSettled = false;
		const finish = (reason, code) => {
			if (handshakeSettled) return;
			handshakeSettled = true;
			if (session.localWs === local) {
				session.localWs = void 0;
				if (session.wsId === id) {
					session.wsId = void 0;
					session.wsPending = [];
					if (code === void 0) this.sendData(session, {
						type: "ws.close",
						id,
						reason
					});
					else this.sendData(session, {
						type: "ws.close",
						id,
						code,
						reason
					});
				}
			}
			try {
				local.terminate();
			} catch {}
		};
		local.on("unexpected-response", (_request, response) => {
			response.resume();
			finish(`upstream_http_${response.statusCode ?? 0}`);
		});
		local.on("open", () => {
			if (session.wsId !== id) {
				try {
					local.close(1e3, "superseded");
				} catch {}
				return;
			}
			handshakeSettled = true;
			this.sendData(session, {
				type: "ws.open",
				id
			});
			const pending = session.wsPending.splice(0);
			for (const queued of pending) this.sendLocalWsFrame(session, queued);
		});
		local.on("message", (data, binary) => {
			if (session.wsId !== id) return;
			const isBinary = binary === true;
			const text = isBinary ? Buffer.isBuffer(data) ? data.toString("base64") : Buffer.from(String(data)).toString("base64") : Buffer.isBuffer(data) ? data.toString("utf8") : String(data);
			this.sendData(session, {
				type: "ws.message",
				id,
				data: text,
				binary: isBinary
			});
		});
		local.on("close", (code, reason) => {
			handshakeSettled = true;
			if (session.localWs === local) {
				session.localWs = void 0;
				if (session.wsId === id) {
					session.wsId = void 0;
					session.wsPending = [];
					this.sendData(session, {
						type: "ws.close",
						id,
						code,
						reason: reason.toString()
					});
				}
			}
		});
		local.on("error", (error) => {
			if (session.localWs === local && session.wsId === id) {
				if (handshakeSettled) {
					session.localWs = void 0;
					session.wsId = void 0;
					session.wsPending = [];
					this.sendData(session, {
						type: "ws.close",
						id,
						reason: error.message
					});
				} else finish(error.message);
			}
		});
	}
	sendLocalWsFrame(session, frame) {
		const socket = session.localWs;
		if (socket?.readyState !== WebSocket.OPEN) return;
		const data = typeof frame.data === "string" ? frame.data : "";
		try {
			socket.send(frame.binary === true ? Buffer.from(data, "base64") : data);
		} catch {}
	}
	/** 发送无需保序的控制帧（hello / ping / pong / chunk / chunk.ack），不进入大帧队列。 */
	sendControl(session, value) {
		if (session.closed) return;
		this.sendRawInner(session, Buffer.from(JSON.stringify(value), "utf8"));
	}
	/** 真正写入底层通道；relay 为外层 base64，DataChannel 为原样 JSON 文本。 */
	sendRawInner(session, payload) {
		if (session.relay) {
			this.send({
				type: "relay",
				sessionId: session.id,
				data: payload.toString("base64")
			});
			return;
		}
		if (session.dc?.readyState !== "open") return;
		try {
			session.dc.send(payload.toString("utf8"));
		} catch {}
	}
	/**
	* 发送业务帧。小帧直接写；大帧且对端支持 chunk-v1 时按单通道有序队列分片发送。
	* 返回 void（与原有调用方兼容）；分片过程中通过 ACK 窗口控制背压，不会淹没服务端发送队列。
	*/
	sendData(session, value) {
		if (session.closed) return;
		const payload = Buffer.from(JSON.stringify(value), "utf8");
		if ((!session.chunking || payload.length <= RELAY_CHUNK_SIZE) && !session.outboxRunning && session.outbox.length === 0) {
			this.sendRawInner(session, payload);
			return;
		}
		session.outbox.push(payload);
		this.pumpOutbox(session);
	}
	async pumpOutbox(session) {
		if (session.outboxRunning) return;
		session.outboxRunning = true;
		try {
			while (!session.closed && session.outbox.length > 0) {
				const payload = session.outbox.shift();
				if (!session.chunking || payload.length <= RELAY_CHUNK_SIZE) {
					this.sendRawInner(session, payload);
					continue;
				}
				await this.sendChunked(session, payload);
			}
		} catch {
			session.outbox = [];
		} finally {
			session.outboxRunning = false;
			if (!session.closed && session.outbox.length > 0) this.pumpOutbox(session);
		}
	}
	async sendChunked(session, payload) {
		const transferId = `h${Date.now().toString(36)}-${String(++session.transferSeq)}`;
		const total = Math.ceil(payload.length / RELAY_CHUNK_SIZE);
		if (total <= 0 || total > RELAY_CHUNK_MAX_TOTAL) throw new Error("chunk_too_large");
		const transfer = {
			id: transferId,
			total,
			acked: 0,
			wake: void 0
		};
		session.chunkTransfer = transfer;
		try {
			for (let index = 0; index < total; index += 1) {
				while (index - transfer.acked >= RELAY_CHUNK_WINDOW) await this.waitChunkAck(session, transfer, index - RELAY_CHUNK_WINDOW + 1);
				if (session.closed) throw new Error("session_closed");
				const start = index * RELAY_CHUNK_SIZE;
				const chunk = payload.subarray(start, Math.min(payload.length, start + RELAY_CHUNK_SIZE));
				this.sendControl(session, {
					type: "chunk",
					transferId,
					index,
					total,
					data: chunk.toString("base64"),
					last: index === total - 1
				});
			}
			await this.waitChunkAck(session, transfer, total);
		} finally {
			if (session.chunkTransfer === transfer) session.chunkTransfer = void 0;
		}
	}
	waitChunkAck(session, transfer, target) {
		return new Promise((resolve, reject) => {
			let settled = false;
			let timer;
			const cleanup = () => {
				if (timer !== void 0) clearTimeout(timer);
				timer = void 0;
				if (transfer.wake === onAck) transfer.wake = void 0;
			};
			const finish = (error) => {
				if (settled) return;
				settled = true;
				cleanup();
				if (error === void 0) resolve();
				else reject(error);
			};
			const onAck = () => {
				if (settled) return;
				if (session.closed) {
					finish(/* @__PURE__ */ new Error("session_closed"));
					return;
				}
				if (transfer.acked >= target) {
					finish();
					return;
				}
				if (timer !== void 0) clearTimeout(timer);
				timer = setTimeout(() => finish(/* @__PURE__ */ new Error("chunk_ack_timeout")), RELAY_CHUNK_ACK_TIMEOUT_MS);
				transfer.wake = onAck;
			};
			if (session.closed) {
				finish(/* @__PURE__ */ new Error("session_closed"));
				return;
			}
			if (transfer.acked >= target) {
				finish();
				return;
			}
			timer = setTimeout(() => finish(/* @__PURE__ */ new Error("chunk_ack_timeout")), RELAY_CHUNK_ACK_TIMEOUT_MS);
			transfer.wake = onAck;
		});
	}
	onChunkAck(session, frame) {
		const transferId = typeof frame.transferId === "string" ? frame.transferId : "";
		const index = typeof frame.index === "number" && Number.isInteger(frame.index) ? frame.index : -1;
		const transfer = session.chunkTransfer;
		if (transfer === void 0 || transfer.id !== transferId || index < 0 || index >= transfer.total) return;
		if (index + 1 > transfer.acked) transfer.acked = index + 1;
		const wake = transfer.wake;
		transfer.wake = void 0;
		wake?.();
	}
	onChunk(session, frame) {
		const transferId = typeof frame.transferId === "string" ? frame.transferId : "";
		const index = typeof frame.index === "number" && Number.isInteger(frame.index) ? frame.index : -1;
		const total = typeof frame.total === "number" && Number.isInteger(frame.total) ? frame.total : -1;
		const encoded = typeof frame.data === "string" ? frame.data : "";
		if (transferId === "" || index < 0 || total <= 0 || total > RELAY_CHUNK_MAX_TOTAL || index >= total) return;
		let entry = session.incomingChunks.get(transferId);
		if (entry === void 0) {
			if (session.incomingChunks.size >= RELAY_CHUNK_MAX_INCOMING_TRANSFERS) return;
			entry = {
				total,
				parts: new Array(total),
				received: 0
			};
			session.incomingChunks.set(transferId, entry);
		} else if (entry.total !== total || index >= entry.total) return;
		if (entry.parts[index] === void 0) {
			entry.parts[index] = Buffer.from(encoded, "base64");
			entry.received += 1;
		}
		this.sendControl(session, {
			type: "chunk.ack",
			transferId,
			index
		});
		if (entry.received < entry.total) return;
		session.incomingChunks.delete(transferId);
		const parts = entry.parts;
		if (parts.some((part) => part === void 0)) return;
		let parsed;
		try {
			parsed = JSON.parse(Buffer.concat(parts).toString("utf8"));
		} catch {
			this.sendControl(session, {
				type: "error",
				message: "invalid_chunk"
			});
			return;
		}
		if (typeof parsed === "object" && parsed !== null) this.handleFrame(session, parsed);
	}
	closePeer(session) {
		session.closed = true;
		const wake = session.chunkTransfer?.wake;
		session.chunkTransfer = void 0;
		wake?.();
		session.outbox = [];
		session.incomingChunks.clear();
		session.localWs?.close(1e3, "session closed");
		session.localWs = void 0;
		session.dc?.close();
		if (session.pc !== void 0) session.pc.close().catch(() => void 0);
	}
	send(value) {
		if (this.socket?.readyState !== WebSocket.OPEN) return;
		this.socket.send(JSON.stringify(value));
	}
};
function normalizeIceServers(raw) {
	if (raw === void 0) return [];
	const result = [];
	for (const item of raw) {
		if (typeof item !== "object" || item === null) continue;
		const record = item;
		const urls = Array.isArray(record.urls) ? record.urls.filter((value) => typeof value === "string") : typeof record.urls === "string" ? [record.urls] : [];
		const username = typeof record.username === "string" ? record.username : void 0;
		const credential = typeof record.credential === "string" ? record.credential : void 0;
		for (const url of urls) result.push({
			urls: url,
			...username === void 0 ? {} : { username },
			...credential === void 0 ? {} : { credential }
		});
	}
	return result;
}
function parseOffer(value) {
	if (typeof value === "string") return {
		type: "offer",
		sdp: value
	};
	if (typeof value !== "object" || value === null) return void 0;
	const record = value;
	if (record.type !== "offer" || typeof record.sdp !== "string") return void 0;
	return {
		type: "offer",
		sdp: record.sdp
	};
}
function readHeaderCaseInsensitive(value, target) {
	if (typeof value !== "object" || value === null) return void 0;
	for (const [key, item] of Object.entries(value)) {
		if (key.toLowerCase() !== target) continue;
		if (typeof item === "string") return item;
		if (Array.isArray(item) && item.every((entry) => typeof entry === "string")) return item.join("; ");
		return;
	}
}
function sanitizeRequestHeaders(value) {
	const blocked = /* @__PURE__ */ new Set([
		"host",
		"cookie",
		"content-length",
		"connection",
		"transfer-encoding"
	]);
	if (typeof value !== "object" || value === null) return {};
	const out = {};
	for (const [key, item] of Object.entries(value)) {
		const name = key.toLowerCase();
		if (blocked.has(name) || typeof item !== "string" || item.length > 4096) continue;
		out[name] = item;
	}
	return out;
}
function sanitizeResponseHeaders(headers) {
	const blocked = /* @__PURE__ */ new Set([
		"content-encoding",
		"content-length",
		"transfer-encoding",
		"connection",
		"set-cookie"
	]);
	const out = {};
	headers.forEach((value, key) => {
		const name = key.toLowerCase();
		if (!blocked.has(name) && value.length <= 4096) out[name] = value;
	});
	return out;
}
async function requestJSON(stateFile, serverUrl, path, init) {
	const url = serverUrl + path;
	let result;
	try {
		result = await accountRequest(stateFile, url, init);
	} catch (error) {
		if (isTlsTrustError(error)) throw new MetasteerAccountError("tls_untrusted", `账号服务端证书不受信任：${serverUrl}`, 0);
		throw new MetasteerAccountError("network_error", `无法连接 ${serverUrl}（${accountNetworkErrorCode(error)}）`, 0);
	}
	let payload;
	try {
		payload = JSON.parse(result.text);
	} catch {
		payload = void 0;
	}
	if (result.status < 200 || result.status >= 300) {
		const record = typeof payload === "object" && payload !== null ? payload : {};
		const error = typeof record.error === "object" && record.error !== null ? record.error : {};
		throw new MetasteerAccountError(typeof error.code === "string" ? error.code : "request_failed", typeof error.message === "string" ? error.message : `请求失败（HTTP ${result.status}）`, result.status);
	}
	if (typeof payload !== "object" || payload === null || payload.ok !== true) throw new MetasteerAccountError("invalid_response", "服务端返回格式不正确", result.status);
	return payload.data;
}
function normalizeServerUrl(input) {
	const raw = input.trim();
	if (raw === "") throw new MetasteerAccountError("invalid_server_url", "内置 Metasteer 服务端配置为空", 400);
	let url;
	try {
		url = new URL(raw);
	} catch {
		throw new MetasteerAccountError("invalid_server_url", "服务端地址必须是完整的 http(s) 地址", 400);
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") throw new MetasteerAccountError("invalid_server_url", "服务端地址只支持 http 或 https", 400);
	if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") throw new MetasteerAccountError("invalid_server_url", "服务端地址不能包含账号、查询参数或片段", 400);
	return url.origin;
}
function sanitizeHostName(value) {
	const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 80);
	return cleaned === "" ? "我的 Host" : cleaned;
}
function normalizeUser(value) {
	return {
		id: String(value.id),
		email: String(value.email),
		displayName: String(value.displayName),
		...value.role === void 0 ? {} : { role: String(value.role) },
		...value.planId === void 0 ? {} : { planId: String(value.planId) }
	};
}
function normalizeHost(value) {
	return {
		id: String(value.id),
		name: String(value.name),
		...value.instanceId === void 0 ? {} : { instanceId: String(value.instanceId) },
		...value.status === void 0 ? {} : { status: String(value.status) },
		...value.online === void 0 ? {} : { online: Boolean(value.online) },
		...value.platform === void 0 ? {} : { platform: String(value.platform) },
		...value.version === void 0 ? {} : { version: String(value.version) },
		...value.tokenMasked === void 0 ? {} : { tokenMasked: String(value.tokenMasked) }
	};
}
async function readAccountState(file) {
	let raw;
	try {
		raw = await readFile(file, "utf8");
	} catch (error) {
		if (error.code === "ENOENT") return void 0;
		throw error;
	}
	let value;
	try {
		value = JSON.parse(raw);
	} catch {
		return;
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) return void 0;
	const record = value;
	if (record.version !== 1 || typeof record.serverUrl !== "string" || typeof record.accessToken !== "string" || typeof record.refreshToken !== "string" || typeof record.user !== "object" || record.user === null) return void 0;
	const user = record.user;
	if (typeof user.id !== "string" || typeof user.email !== "string" || typeof user.displayName !== "string") return void 0;
	const accessExpiresAt = typeof record.accessExpiresAt === "number" ? record.accessExpiresAt : 0;
	return {
		version: 1,
		serverUrl: normalizeServerUrl(record.serverUrl),
		accessToken: record.accessToken,
		refreshToken: record.refreshToken,
		accessExpiresAt,
		user: normalizeUser(user),
		...typeof record.host === "object" && record.host !== null ? { host: normalizeHost(record.host) } : {},
		...typeof record.hostToken === "string" ? { hostToken: record.hostToken } : {},
		...typeof record.wsUrl === "string" ? { wsUrl: record.wsUrl } : {},
		...typeof record.protocol === "string" ? { protocol: record.protocol } : {},
		...Array.isArray(record.iceServers) ? { iceServers: record.iceServers } : {},
		...record.p2p === void 0 ? {} : { p2p: record.p2p },
		savedAt: typeof record.savedAt === "number" ? record.savedAt : Date.now()
	};
}
//#endregion
//#region src/task-events.ts
const TASK_EVENT_DEBOUNCE_MS = 1e3;
function turnNumber(value) {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}
function turnData(value) {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return {
		turn: 0,
		completed: false
	};
	const record = value;
	const reason = record.reason;
	const completed = typeof reason === "string" ? reason === "completed" : reason !== null && typeof reason === "object" && reason.kind === "completed";
	return {
		turn: turnNumber(record.turn),
		completed
	};
}
/**
* Subscribe to completed root turns. Subagent turns are skipped so one task
* announces once, and rapid turn boundaries collapse into a single event.
* Returns a disposer that also drops pending debounces.
*/
function watchTaskCompletions(ctx, options) {
	const debounceMs = options.debounceMs ?? 1e3;
	const pending = /* @__PURE__ */ new Map();
	const disposeListener = ctx.on("session/event", (session, event) => {
		if (event.type !== "turn/end") return;
		const { turn, completed } = turnData(event.data);
		if (!completed) return;
		if (session.header?.parentSession !== void 0 && session.header?.parentSession !== null) return;
		const sessionId = String(session.id);
		options.log?.("task-completed-observed", {
			sessionId,
			turn
		});
		const previous = pending.get(sessionId);
		if (previous !== void 0) clearTimeout(previous);
		pending.set(sessionId, setTimeout(() => {
			pending.delete(sessionId);
			options.log?.("task-completed-announced", {
				sessionId,
				turn
			});
			options.onTaskCompleted(Object.freeze({
				sessionId,
				turn
			}));
		}, debounceMs));
	});
	return () => {
		disposeListener();
		for (const timer of pending.values()) clearTimeout(timer);
		pending.clear();
	};
}
/** One subscription feeding every live gateway; gateways register on start. */
var TaskEventHub = class {
	sinks = /* @__PURE__ */ new Set();
	/** Register a sink; returns its disposer. */
	add(sink) {
		this.sinks.add(sink);
		return () => {
			this.sinks.delete(sink);
		};
	}
	/** Fan out to a snapshot so a failing sink cannot break its siblings. */
	broadcast(event) {
		for (const sink of [...this.sinks]) try {
			sink.broadcastTaskEvent(event);
		} catch {}
	}
	/** Visible for tests. */
	get size() {
		return this.sinks.size;
	}
};
//#endregion
//#region src/host-entries.ts
/** Ordering used both for display and for the phone's own preference heuristics. */
const ENTRY_ORDER = Object.freeze([
	"lan",
	"frp",
	"cloudflared",
	"cpolar",
	"origin",
	"tailscale",
	"p2p"
]);
/**
* Build the Host's entry list from the LAN origin and the live provider states.
*
* 只收 `ready` 的通道：`starting` / `connecting` 的地址此刻连不上，提前放进清单
* 只会让手机在错误地址上超时重试，看起来就像远程入口坏了。
* @param input - LAN origins and per-provider status objects.
* @returns Deduplicated entries, LAN first, then a stable provider order.
*/
function collectHostEntries(input) {
	const entries = [];
	const seen = /* @__PURE__ */ new Set();
	const push = (value, kind, verified) => {
		const entry = parsePublicEntry(value);
		if (entry === void 0 || seen.has(entry.origin)) return;
		seen.add(entry.origin);
		entries.push(Object.freeze({
			origin: entry.origin,
			kind,
			verified
		}));
	};
	for (const origin of input.lan ?? []) push(origin, "lan", true);
	const providers = input.providers ?? {};
	for (const kind of ENTRY_ORDER) {
		if (kind === "lan" || kind === "p2p") continue;
		const provider = providers[kind];
		if (provider === void 0 || provider.enabled !== true || provider.state !== "ready") continue;
		if (provider.origin === void 0) continue;
		push(provider.origin, kind, true);
	}
	return Object.freeze(entries);
}
/** Origins only, in the order {@link collectHostEntries} produced them. */
function hostEntryOrigins(entries) {
	return Object.freeze(entries.map((entry) => entry.origin));
}
//#endregion
//#region src/diagnostics.ts
/** Recognize the active remote-web-ui boot hook without evaluating or modifying it. */
function hasCompetingRemoteChannelBoot(rows) {
	return rows.some((row) => row.kind === "script" && row.text?.includes("__DSH_REMOTE_CHANNEL_BOOT__") === true);
}
const REMOTE_ERROR_GUIDANCE = Object.freeze({
	component_missing: "重新安装完整插件包。",
	funnel_permission_required: "继续完成 Tailscale Funnel 授权。",
	funnel_https_required: "继续完成 Tailscale HTTPS 授权。",
	funnel_start_failed: "重新打开授权页并允许 Funnel。",
	funnel_start_timeout: "检查网络后点击“重新连接”。",
	tailscale_dns_missing: "确认 Tailscale 登录仍有效后重新连接。",
	sidecar_launch_failed: "重新安装完整插件包后重试。",
	sidecar_stopped: "点击“重新连接”。",
	sidecar_exited: "点击“重新连接”；仍失败时复制诊断报告。",
	control_channel_failed: "点击“重新连接”。",
	cpolar_component_missing: "先安装 cpolar 官方组件。",
	cpolar_component_invalid: "彻底移除 cpolar 组件后重新安装。",
	cpolar_config_missing: "保存 cpolar Authtoken 后重试。",
	cpolar_config_invalid: "重新保存 cpolar Authtoken。",
	cpolar_start_timeout: "检查网络后点击“重新连接”。",
	cpolar_stopped: "点击“重新连接”。",
	cpolar_exited: "点击“重新连接”；仍失败时复制诊断报告。",
	cloudflared_component_missing: "先安装 cloudflared 官方组件。",
	cloudflared_component_invalid: "彻底移除 cloudflared 组件后重新安装。",
	cloudflared_port_unavailable: "无法分配本机远程网关端口，请重试。",
	cloudflared_launch_failed: "重新安装 cloudflared 官方组件后重试。",
	cloudflared_start_timeout: "检查网络后点击“重新连接”。",
	cloudflared_stopped: "点击“重新连接”。",
	cloudflared_exited: "点击“重新连接”；仍失败时复制诊断报告。",
	cloudflared_invalid_output: "cloudflared 返回了无法识别的状态。",
	cloudflared_invalid_origin: "cloudflared 返回的公网地址未通过校验。",
	origin_config_missing: "先保存自有反向代理配置。",
	origin_config_invalid: "重新保存自有反向代理配置。",
	origin_listen_port_in_use: "更换 HTTP 后端端口；不要使用局域网的 6666、DSH 自身的 3080，或已被 cloudflared 隧道占用的 3444。",
	origin_listen_address_unavailable: "监听地址不属于当前电脑，请重新选择本机的私网 IPv4 地址。",
	origin_gateway_start_failed: "检查 HTTP 后端监听地址和端口后重新连接。",
	frp_component_missing: "先安装 FRP 官方组件。",
	frp_component_invalid: "彻底清理 FRP 组件后重新安装。",
	frp_config_missing: "先保存自建 FRP 连接配置。",
	frp_config_verify_failed: "检查服务器地址、端口、Token 和公开域名。",
	frp_vhost_publicly_reachable: "将 frps 的 HTTP vhost 监听限制到 127.0.0.1。",
	frp_vhost_probe_failed: "确认 VPS 地址可解析后重新连接。",
	frp_launch_failed: "重新安装 FRP 官方组件后重试。",
	frp_start_timeout: "确认 frps、Caddy 和域名解析正常后重新连接。",
	frp_proxy_name_in_use: "该 frps 上已有同名代理：在另一台 DSH 电脑上关闭自建 FRP，或在 frps 上清掉该代理后重新连接。",
	frp_remote_port_in_use: "公网入口端口被其他代理占用：改用其他入口端口后重新连接。",
	frp_proxy_start_failed: "查看 frps 日志与 allowPorts，确认它能接受该代理名和入口端口。",
	frp_discovery_mismatch: "公开域名连接到了另一台电脑，请核对 Caddy 与 frps 配置。",
	frp_discovery_invalid: "公开域名返回了非dsh-yuyuan-m响应。",
	frp_stopped: "点击“重新连接”。",
	frp_exited: "检查 VPS 配置后重新连接；仍失败时复制诊断报告。",
	gateway_start_failed: "确认 DSH 正在运行后重新连接。"
});
function check(id, status, reason, label, detail, action, facts) {
	return Object.freeze({
		id,
		status,
		reason,
		...facts === void 0 ? {} : { facts: Object.freeze(facts) },
		label,
		detail,
		...action === void 0 ? {} : { action }
	});
}
function maskLanOrigin(origin) {
	if (origin === void 0) return "未分配";
	try {
		const url = new URL(origin);
		const octets = url.hostname.split(".");
		const host = octets.length === 4 ? `${octets[0]}.${octets[1]}.${octets[2]}.x` : "局域网地址";
		return `${url.protocol}//${host}${url.port === "" ? "" : `:${url.port}`}`;
	} catch {
		return "地址格式无效";
	}
}
function remoteSuffix(origin) {
	if (origin === void 0) return "未分配";
	try {
		const hostname = new URL(origin).hostname;
		if (hostname.endsWith(".ts.net")) return "*.ts.net";
		if (hostname.endsWith(".trycloudflare.com")) return "*.trycloudflare.com";
		for (const suffix of [
			".cpolar.cn",
			".cpolar.io",
			".cpolar.top",
			".cpolar.com"
		]) if (hostname.endsWith(suffix)) return `*${suffix}`;
		return "公共 HTTPS 地址";
	} catch {
		return "地址格式无效";
	}
}
function defaultFirewallProbe(platform = process.platform) {
	return async (port) => {
		if (platform !== "win32") return { state: "not-applicable" };
		if (port === void 0) return { state: "unknown" };
		const script = [
			"$specs = @(@{ Name = 'DSH Mobile HTTPS'; Protocol = 'TCP' }, @{ Name = 'DSH Mobile Discovery'; Protocol = 'UDP' })",
			"$ready = $true",
			"$specs | ForEach-Object {",
			"  $spec = $_",
			"  $rule = Get-NetFirewallRule -DisplayName $spec.Name -ErrorAction SilentlyContinue | Where-Object { $_.Enabled -eq 'True' -and $_.Direction -eq 'Inbound' -and $_.Action -eq 'Allow' } | Select-Object -First 1",
			"  if ($null -eq $rule) { $ready = $false; return }",
			"  $filters = @($rule | Get-NetFirewallPortFilter -ErrorAction SilentlyContinue)",
			`  $matching = @($filters | Where-Object { $_.Protocol -eq $spec.Protocol -and ($_.LocalPort -eq 'Any' -or $_.LocalPort -eq '${String(port)}') })`,
			"  if ($matching.Count -eq 0) { $ready = $false }",
			"}",
			"if ($ready) { 'ready' } else { 'missing' }"
		].join("; ");
		try {
			return { state: (await execFileText("powershell.exe", [
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				script
			], {
				encoding: "utf8",
				timeout: 3e3,
				windowsHide: true
			})).stdout.trim() === "ready" ? "ready" : "missing" };
		} catch {
			return { state: "unknown" };
		}
	};
}
/** Reserve one six-second window per egress so the desktop's 15-second request can finish. */
function remoteDiagnosticTimeoutMs(_origin) {
	return 6e3;
}
const TUNNEL_HEADER_LIMIT_BYTES = 65536;
function proxyExcludedByNoProxy(target, raw) {
	const text = raw.trim().toLowerCase();
	if (text === "") return false;
	const hostname = target.hostname.toLowerCase();
	const host = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
	const targetPort = target.port === "" ? target.protocol === "https:" ? 443 : 80 : Number(target.port);
	for (const entry of text.split(/[\s,]+/)) {
		let value = entry;
		if (value === "") continue;
		if (value === "*") return true;
		if (value.includes("/")) continue;
		let port;
		if (value.startsWith("[")) {
			const bracket = value.indexOf("]");
			if (bracket < 0) continue;
			const tail = value.slice(bracket + 1);
			if (tail !== "") {
				if (!/^:\d+$/u.test(tail)) continue;
				port = Number(tail.slice(1));
			}
			value = value.slice(1, bracket);
		} else if ((value.match(/:/gu) ?? []).length === 1) {
			const separator = value.lastIndexOf(":");
			const suffix = value.slice(separator + 1);
			if (!/^\d+$/u.test(suffix)) continue;
			port = Number(suffix);
			value = value.slice(0, separator);
		}
		if (port !== void 0 && port !== targetPort) continue;
		if (value.startsWith("*.")) value = value.slice(2);
		else if (value.startsWith(".")) value = value.slice(1);
		if (value === "") continue;
		if (host === value || host.endsWith(`.${value}`)) return true;
	}
	return false;
}
/**
* Resolve the relay egress configured in the environment for `origin`.
*
* Honors `HTTPS_PROXY` (then `ALL_PROXY`, then the generic `HTTP_PROXY`) for an
* HTTPS target, and `http_proxy`/`HTTP_PROXY`/`ALL_PROXY` for a plain one, unless
* `NO_PROXY`/`no_proxy` covers the host. Only a plain `http://<host>:<port>`
* relay is usable: SOCKS or a TLS-to-proxy configuration would need a different
* tunnel, so absent that the probe keeps its direct semantics.
*/
function configuredProxyFor(origin, env = process.env) {
	let target;
	try {
		target = new URL(origin);
	} catch {
		return;
	}
	if (proxyExcludedByNoProxy(target, env.NO_PROXY ?? env.no_proxy ?? "")) return void 0;
	const candidates = target.protocol === "https:" ? [
		env.https_proxy ?? env.HTTPS_PROXY,
		env.all_proxy ?? env.ALL_PROXY,
		env.http_proxy ?? env.HTTP_PROXY
	] : [env.http_proxy ?? env.HTTP_PROXY, env.all_proxy ?? env.ALL_PROXY];
	for (const candidate of candidates) {
		if (typeof candidate !== "string" || candidate.trim() === "") continue;
		try {
			const proxy = new URL(candidate.trim());
			if (proxy.protocol !== "http:" || proxy.hostname === "") continue;
			return proxy;
		} catch {
			continue;
		}
	}
}
/** One reachability probe through an HTTP relay: CONNECT, TLS, then a status line. */
async function relayProbeThroughProxy(target, proxy, budgetMs = remoteDiagnosticTimeoutMs(target.origin)) {
	const started = performance.now();
	return new Promise((resolve, reject) => {
		let settled = false;
		let hopRequest;
		let rawSocket;
		let secureSocket;
		let timer;
		const finish = (outcome) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			secureSocket?.destroy();
			rawSocket?.end();
			rawSocket?.destroy();
			hopRequest?.destroy();
			if (outcome.error !== void 0) reject(outcome.error);
			else resolve(outcome.value ?? {
				status: 0,
				latencyMs: 0
			});
		};
		timer = setTimeout(() => {
			finish({ error: /* @__PURE__ */ new Error("proxy_tunnel_timeout") });
		}, Math.max(1, budgetMs));
		timer.unref();
		const hopPort = target.port === "" ? target.protocol === "https:" ? 443 : 80 : Number(target.port);
		const hopPath = `${target.hostname}:${hopPort}`;
		const headers = {
			host: hopPath,
			"proxy-connection": "keep-alive"
		};
		if (proxy.username !== "") headers["proxy-authorization"] = `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`, "utf8").toString("base64")}`;
		hopRequest = request({
			host: proxy.hostname,
			port: proxy.port === "" ? 80 : Number(proxy.port),
			method: "CONNECT",
			path: hopPath,
			headers,
			agent: false
		});
		hopRequest.once("connect", (response, socket) => {
			if (settled) {
				socket.destroy();
				return;
			}
			rawSocket = socket;
			if (response.statusCode !== 200) {
				finish({ error: /* @__PURE__ */ new Error(`proxy_tunnel_rejected_${response.statusCode ?? "unknown"}`) });
				return;
			}
			const secure = connect$1({
				socket,
				servername: target.hostname,
				rejectUnauthorized: true
			});
			secureSocket = secure;
			secure.once("secureConnect", () => {
				if (settled) return;
				secure.write([
					`GET ${target.pathname}${target.search} HTTP/1.1`,
					`Host: ${target.host}`,
					"User-Agent: dsh-mobile-diagnostics",
					"Accept-Encoding: identity",
					"Connection: close",
					"",
					""
				].join("\r\n"));
			});
			let buffered = Buffer.alloc(0);
			secure.on("data", (chunk) => {
				buffered = Buffer.concat([buffered, chunk]);
				if (buffered.byteLength > TUNNEL_HEADER_LIMIT_BYTES) {
					finish({ error: /* @__PURE__ */ new Error("proxy_tunnel_oversized_response") });
					return;
				}
				const end = buffered.indexOf("\r\n\r\n");
				if (end < 0) return;
				const statusLine = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/u.exec(buffered.subarray(0, end).toString("latin1"))?.[1];
				const status = Number.parseInt(statusLine ?? "", 10);
				if (!Number.isSafeInteger(status) || status < 100) {
					finish({ error: /* @__PURE__ */ new Error("proxy_tunnel_invalid_response") });
					return;
				}
				finish({ value: {
					status,
					latencyMs: Math.max(0, Math.round(performance.now() - started))
				} });
			});
			secure.once("error", (error) => {
				finish({ error });
			});
			secure.once("close", () => {
				finish({ error: /* @__PURE__ */ new Error("proxy_tunnel_closed") });
			});
		});
		hopRequest.once("error", (error) => {
			finish({ error });
		});
		hopRequest.end();
	});
}
/** Bounded supplementary DNS context for a failed direct attempt. */
async function unreachableWithDnsContext(hostname, budgetMs) {
	let fakeIp = false;
	let timer;
	try {
		fakeIp = (await Promise.race([lookup(hostname, { all: true }), new Promise((_resolve, reject) => {
			timer = setTimeout(() => {
				reject(/* @__PURE__ */ new Error("dns_context_timeout"));
			}, Math.max(1, budgetMs));
			timer.unref();
		})])).some(({ address }) => {
			const [first, second] = address.split(".").map(Number);
			return first === 198 && (second === 18 || second === 19);
		});
	} catch {} finally {
		clearTimeout(timer);
	}
	return {
		state: "unreachable",
		...fakeIp ? { fakeIp: true } : {}
	};
}
async function fetchRemoteHealth(target, budgetMs) {
	const started = performance.now();
	try {
		const response = await fetch(target, {
			cache: "no-store",
			redirect: "error",
			signal: AbortSignal.timeout(Math.max(1, budgetMs - 500))
		});
		const latencyMs = Math.max(0, Math.round(performance.now() - started));
		if (response.status === 429) return {
			state: "rate-limited",
			latencyMs
		};
		return response.ok ? {
			state: "ready",
			latencyMs
		} : {
			state: "unreachable",
			latencyMs
		};
	} catch {
		return unreachableWithDnsContext(target.hostname, Math.max(1, budgetMs - (performance.now() - started)));
	}
}
/**
* Answer "is the public endpoint reachable" from the machine's own egress.
*
* A direct attempt stays authoritative first. When it fails and the environment
* configures an HTTP relay that `NO_PROXY` does not exclude, one tunnelled
* attempt runs: a self-managed Funnel origin otherwise resolves to this
* machine's tailnet address, where nothing serves the funnel port locally, so
* the direct measurement reports an outage while the relay's egress — the same
* public path a phone takes — still succeeds. When both fail, the original
* direct observation (including its Fake-IP context) stands unchanged.
*/
async function probeRemoteHealth(origin, options = {}) {
	if (origin === void 0) return { state: "not-applicable" };
	let target;
	try {
		target = new URL("/mobile-access/health", origin);
	} catch {
		return { state: "not-applicable" };
	}
	const budgetMs = remoteDiagnosticTimeoutMs(origin);
	const observation = await (options.direct ?? fetchRemoteHealth)(target, budgetMs);
	if (observation.state !== "unreachable") return observation;
	const relay = configuredProxyFor(origin, options.env ?? process.env);
	if (relay === void 0) return observation;
	const tunnel = options.tunnel ?? relayProbeThroughProxy;
	try {
		const { status, latencyMs } = await tunnel(target, relay, budgetMs);
		if (status === 429) return {
			state: "rate-limited",
			latencyMs,
			viaProxy: true
		};
		return status >= 200 && status < 300 ? {
			state: "ready",
			latencyMs,
			viaProxy: true
		} : observation;
	} catch {
		return observation;
	}
}
async function defaultRemoteProbe(origin) {
	return probeRemoteHealth(origin);
}
function reportLine(entry) {
	return `[${entry.status.toUpperCase()}] ${entry.label}: ${entry.detail}${entry.action === void 0 ? "" : ` ${entry.action}`}`;
}
/** Run bounded read-only checks and return a report safe to paste into an issue. */
async function collectConnectionDiagnostics(snapshot, probes = {}) {
	const checks = [];
	const remoteProbe = snapshot.remote.provider !== "origin" && snapshot.remote.running && snapshot.remote.state === "ready" && snapshot.remote.origin !== void 0 ? (probes.remote ?? defaultRemoteProbe)(snapshot.remote.origin) : Promise.resolve({ state: "not-applicable" });
	const [firewall, remoteObservation] = await Promise.all([(probes.firewall ?? defaultFirewallProbe())(snapshot.lan.port), remoteProbe]);
	checks.push(check("versions", "ok", "versions-current", "版本兼容", `插件 ${DSH_MOBILE_VERSION}，DSH ${snapshot.dshVersion}，客户端 App 最低 ${MINIMUM_ANDROID_APP_VERSION}。`));
	if (snapshot.competingRemoteChannelBoot === true) checks.push(check("remote-plugin-conflict", "warning", "competing-remote-channel", "第三方远程插件", "检测到另一套远程请求通道脚本；手机页面可能进入该插件自己的配对流程。", "在电脑端关闭 dsh-remote-web-ui 的远程访问后刷新，再使用dsh-yuyuan-m当前二维码配对；不要混用两种配对码。"));
	if (snapshot.lan.configured === false) checks.push(check("network", "error", "lan-setup-required", "局域网配置", "尚未完成局域网初始化。", "返回局域网页选择网卡并完成配置。"));
	else if (snapshot.lan.networkError !== void 0) checks.push(check("network", "error", "network-unavailable", "局域网网卡", "已保存的网卡当前不可用。", "重新运行 dsh-mobile setup。"));
	else if (snapshot.lan.configuredInterface !== void 0) {
		const interfaceName = snapshot.lan.interfaceName ?? snapshot.lan.configuredInterface;
		checks.push(check("network", "ok", "network-interface", "局域网网卡", `正在跟随 ${interfaceName}。`, void 0, { interfaceName }));
	} else checks.push(check("network", "info", "network-fixed", "局域网网卡", "当前使用固定网络配置。"));
	if (snapshot.lan.running && snapshot.lan.origin !== void 0) {
		const endpointSuffix = maskLanOrigin(snapshot.lan.origin);
		checks.push(check("lan", "ok", "lan-ready", "局域网网关", `已监听 ${endpointSuffix}，配对入口可用。`, void 0, { endpointSuffix }));
	} else checks.push(check("lan", "info", "lan-off", "局域网网关", "当前未开启。", "需要手机直连时开启局域网访问。"));
	if (firewall.state === "ready") checks.push(check("firewall", "ok", "firewall-ready", "Windows 防火墙", "局域网 TCP 与发现规则已启用。"));
	else if (firewall.state === "missing") checks.push(check("firewall", "warning", "firewall-missing", "Windows 防火墙", "未找到完整的局域网放行规则。", "以管理员身份重新运行 dsh-mobile setup。"));
	else if (firewall.state === "unknown") checks.push(check("firewall", "info", "firewall-unknown", "Windows 防火墙", "系统未允许插件读取防火墙状态。", "若手机找不到电脑，以管理员身份重新运行 setup。"));
	if (snapshot.account !== void 0 && snapshot.account.status === "connected") {
		if (snapshot.account.hostOnline) checks.push(check("account", "ok", "account-linked", "账号直连", `Host 已绑定账号，P2P 在线 · ${String(snapshot.account.sessions)} 个活动会话。`, void 0, { sessions: snapshot.account.sessions }));
		else checks.push(check("account", "warning", "account-offline", "账号直连", "Host 已绑定账号，但 P2P 信令尚未连接。", "打开账号页刷新状态，并检查服务端地址与网络。", { sessions: snapshot.account.sessions }));
	} else if (snapshot.account !== void 0 && snapshot.account.status === "pending") checks.push(check("account", "info", "account-pending", "账号直连", "正在等待手机确认一次性设备授权码。", "用同一账号的手机扫码，或打开确认页输入授权码。"));
	else checks.push(check("account", "info", "account-disconnected", "账号直连", "这台 Host 尚未登录账号。", "打开账号页生成二维码，用同一账号的手机扫码后即可直连。"));
	if (!snapshot.remote.running || snapshot.remote.state === "off") checks.push(check("remote", "info", "remote-off", "远程通道", "当前未启用。", void 0, { provider: snapshot.remote.provider }));
	else if (snapshot.remote.provider === "origin" && snapshot.remote.state === "ready") checks.push(check("remote", "info", "remote-origin-ready", "远程通道", "私网 HTTP 后端已就绪；未检测公网 HTTPS、证书或 WebSocket 连通性。", "在手机上经反向代理验证连接；代理须保留原始 Host（含端口）并支持 WebSocket。", { provider: "origin" }));
	else if (snapshot.remote.state === "ready" && snapshot.remote.origin !== void 0) {
		const endpointSuffix = remoteSuffix(snapshot.remote.origin);
		const facts = {
			provider: snapshot.remote.provider,
			endpointSuffix,
			...remoteObservation.latencyMs === void 0 ? {} : { latencyMs: remoteObservation.latencyMs },
			...remoteObservation.viaProxy === true ? { viaProxy: true } : {}
		};
		if (remoteObservation.state === "ready") checks.push(check("remote", remoteObservation.viaProxy === true ? "warning" : "ok", "remote-ready", "远程通道", remoteObservation.viaProxy === true ? `电脑经代理可访问 ${endpointSuffix}，但尚未验证手机能否连接。` : `${snapshot.remote.provider} 公共地址 ${endpointSuffix} 可达，往返约 ${String(remoteObservation.latencyMs ?? 0)} ms。`, remoteObservation.viaProxy === true ? "请在手机上测试远程连接。" : void 0, facts));
		else if (remoteObservation.state === "rate-limited") checks.push(check("remote", "warning", "remote-rate-limited", "远程通道", remoteObservation.viaProxy === true ? "电脑经代理访问时观察到限流，尚未验证手机能否连接。" : "公共地址可达，但本次检查观察到服务限流。", "稍后重试；旧会话会按需加载以减少流量。", facts));
		else if (snapshot.remote.provider === "tailscale" && remoteObservation.fakeIp === true) checks.push(check("remote", "error", "remote-fake-ip", "远程通道", "Tailscale 地址被当前 VPN 或 DNS 代理接管，但 TLS 链路未建立。", "切换 VPN 节点或代理模式；仍失败时改用 cpolar。", facts));
		else if (snapshot.remote.provider === "frp") checks.push(check("remote", "info", "remote-frp-registered", "远程通道", "frps 已接受当前 Host 的代理注册；本机回环复检未通过，手机可经公网地址直接连接。", "若手机仍无法连接，检查 frps 的公网端口与安全组。", facts));
		else checks.push(check("remote", "error", "remote-unreachable", "远程通道", "提供方显示已就绪，但公共地址暂不可达。", "点击“重新连接”；仍失败时检查提供方状态。", facts));
	} else if (snapshot.remote.state === "starting" || snapshot.remote.state === "connecting" || snapshot.remote.state === "needs-login") {
		const needsLogin = snapshot.remote.state === "needs-login";
		checks.push(check("remote", "warning", needsLogin ? "remote-needs-login" : "remote-connecting", "远程通道", needsLogin ? "等待完成 Tailscale 登录。" : "仍在建立连接。", needsLogin ? "返回远程页继续登录。" : "等待片刻后重新检查。", { provider: snapshot.remote.provider }));
	} else {
		const controllerCode = snapshot.remote.errorCode ?? snapshot.remote.state;
		checks.push(check("remote", "error", "remote-controller-error", "远程通道", `连接未建立（${controllerCode}）。`, REMOTE_ERROR_GUIDANCE[controllerCode] ?? "返回远程页点击“重新连接”。", {
			provider: snapshot.remote.provider,
			controllerCode
		}));
	}
	checks.push(check("phone-network", "info", "phone-network-unknown", "手机网络", "电脑无法判断路由器是否隔离了手机。", "局域网仍失败时，确认手机与电脑在同一网络，并关闭访客网络或 AP 隔离。"));
	const overall = checks.some((entry) => entry.status === "error") ? "error" : checks.some((entry) => entry.status === "warning") ? "attention" : "ok";
	const summary = overall === "ok" ? "连接基础检查正常。" : overall === "attention" ? "发现需要留意的项目。" : "发现会影响连接的问题。";
	const report = [
		"dsh-yuyuan-m诊断报告",
		`生成时间: ${(/* @__PURE__ */ new Date()).toISOString()}`,
		`版本: plugin=${DSH_MOBILE_VERSION}; dsh=${snapshot.dshVersion}; min-app=${MINIMUM_ANDROID_APP_VERSION}`,
		`LAN: ${snapshot.lan.running ? "on" : "off"}; endpoint=${maskLanOrigin(snapshot.lan.origin)}`,
		`Remote: provider=${snapshot.remote.provider}; state=${snapshot.remote.state}; endpoint=${remoteSuffix(snapshot.remote.origin)}`,
		...checks.map(reportLine)
	].join("\n");
	return Object.freeze({
		version: 1,
		generatedAt: Date.now(),
		overall,
		versions: Object.freeze({
			plugin: DSH_MOBILE_VERSION,
			dsh: snapshot.dshVersion,
			minimumAndroidApp: MINIMUM_ANDROID_APP_VERSION
		}),
		summary,
		checks: Object.freeze(checks),
		report
	});
}
//#endregion
//#region src/mobile-guide.ts
/** Compose the guide with the current customization state injected. */
function buildMobileGuide(state) {
	const styleLine = state.hasCustomCss ? "存在（已检测到文件，需在已配对页面验证加载）" : "不存在（使用内置默认样式）";
	const scriptLine = state.hasCustomJs ? "存在（已检测到文件，需在已配对页面验证加载）" : "不存在（无自定义脚本）";
	const extensionLines = state.extensions.length === 0 ? "（无）" : state.extensions.map((entry) => `- ${entry.id}（${entry.name} v${entry.version}）${entry.executionMode === void 0 ? "" : ` · ${entry.executionMode}${entry.executionState === "unavailable" ? " · 当前不可用，需要显式重启扩展" : ""}`}`).join("\n");
	const failureLine = state.failedExtensionCount > 0 ? `注意：${state.failedExtensionCount} 个扩展的电脑端 host 激活失败，如改动相关扩展请先检查其 host.mjs 与 extension.json。` : "";
	return `${`## 本机定制文件与扩展状态（改动前必读，避免覆盖已有定制）

- 定制目录：${state.directory}（所有改动只允许在这里进行）
- mobile.css：${styleLine}
- mobile.js：${scriptLine}
- 已安装扩展：
${extensionLines}
${failureLine}

“恢复默认”操作说明：当用户要求恢复默认 / 还原初始外观时，删除 mobile.css 与 mobile.js 两个文件（删除后手机端自动回到内置默认外观，无需创建占位文件），并按需删除 extensions/ 下的扩展目录。\n\n`}${MOBILE_CUSTOMIZATION_GUIDE_BODY}`;
}
/**
* Static body of the customization guide. Kept separate from the injected
* state snapshot so the two concerns stay easy to edit independently.
*/
const MOBILE_CUSTOMIZATION_GUIDE_BODY = `你在为用户定制 dsh-yuyuan-m 的手机端。dsh-yuyuan-m 是一个把电脑上的 DeepSeek Harness 带到手机浏览器的插件，手机端界面和能力都来自本机文件。

所有改动只允许在 $DSH_HOME/yuyuan-host/ 目录内进行，绝不修改 DeepSeek Harness 的源码或其他目录。$DSH_HOME 是 DeepSeek Harness 的配置目录（通常为 ~/.dsh），先确认它的实际路径再操作。

手机端的能力分两层，按用户需求选择改动目标：

1. 界面与交互 —— 只改外观和交互，不需要碰电脑的文件或程序：
   - $DSH_HOME/yuyuan-host/mobile.css：手机端样式
   - $DSH_HOME/yuyuan-host/mobile.js：手机端脚本，用 window.dshMobile.register(({ root }) => { ... }) 把内容挂载到 root，返回清理函数
   - 保存后已配对的 dsh-yuyuan-m 页面会自动检查并应用，无需重启；文件存在不表示某个页面已成功加载

定制资源通过 dsh-yuyuan-m Gateway 的移动配对会话认证。普通 DSH 网页的登录凭据不等于移动配对凭据；直接打开普通 DSH 地址或仅用手机视口预览，不能据此验证 mobile.css / mobile.js。若扩展 manifest 返回 401，页面不会继续加载定制样式与脚本；先确认是通过“移动访问”配对入口进入，并检查实际请求与页面中的定制样式，不要盲改 CSS 或放松认证。核对 Cookie 时只确认是否存在，不读取或公开其值。

动手前先读已有的定制文件。若要调整 DSH 自带的输入框、侧栏或设置等现有界面，先确认当前 DSH 版本与手机页面模式（专用移动页面或 ?frontend=stock），只读核对运行页面的 DOM、属性和样式；本机有同版本前端源码时可参考相应组件，没有源码时可查看已安装的客户端产物，不必下载源码。优先使用扩展 API、插槽和稳定的 data-* 标记，不凭猜测依赖构建类名。只读查看不改变前述写入范围。

旧 CSS 可能覆盖新版内置修复。先备份并在同一会话、方向和字号下对比有无该样式，不要无症状叠加旧补丁。CSS Modules 的后缀／子串匹配必须限定到已核对的区域祖先，例如 [data-dsh-mobile-header] [class*="_titleRow"]；不要裸匹配整页。display: none 会让其中的操作不可用，不得把隐藏功能描述成折叠。

2. 电脑端能力 —— 手机需要读电脑文件、执行命令或访问硬件时，创建扩展：
   - 目录：$DSH_HOME/yuyuan-host/extensions/<id>/，id 用小写字母数字和连字符（如 media-remote）
   - extension.json：{"schemaVersion":1,"id":"<id>","name":"显示名","version":"0.1.0","description":"说明"}
   - host.mjs：电脑端 Node.js 代码（可信本地代码，可读写文件、执行命令）。导出默认函数 (api) => { ... }，用 api.action('名称', { input, run }) 注册动作、api.route({ method, path, handle }) 注册路由、api.effect(fn) 注册清理。input 可以直接使用 api.schema.object(...) 等 Schemastery schema，也可以传入带 parse(value) 的适配器；两种形式都会在动作执行前校验并规范化输入。
   - 执行方式见上方实际状态。默认 in-process；插件配置可按扩展选择 worker。Worker 中 api.context 只有 logger，不能调用 Cordis 服务；api.manifest、schema、action、route、effect 仍可用。不要把需要 Cordis 的扩展偷偷改成 Worker，也不要在 extension.json 中添加执行模式字段。
   - 动作与路由的执行有时间预算：默认 30 秒（输入校验也计入），可用 api.action('名称', { input, run, timeoutMs }) 或 api.route({ ..., timeoutMs }) 按操作覆盖（1–300000 的整数毫秒）。超时或调用方取消后，调用方收到 500 extension_action_timeout / extension_route_timeout（或取消原因）；这只表示调用方不再等待，底层代码可能仍在运行并已产生副作用，请在 run / handle 中响应 signal 实现协作式取消。路由的预算到 handle() 返回响应为止，不影响已返回流的存活。若某扩展存在调用方已离开（超时或取消）但仍未结束的操作，后续对该扩展的新调用会收到 503 extension_busy，直到该操作真正结束。
   - mobile.js：手机端脚本，用 window.dshMobile.define({ apiVersion:1, id:'<id>', activate(api) { ... } })，activate 返回清理函数
   - mobile.css：手机端样式（可选）
   - assets/：手机端静态资源（可选）
   - mobile.js 里用 api.host.invoke('动作名', 输入) 调 host.mjs 的 action（请求会按 application/json 发送），api.host.fetch('/路由路径') 调 route，api.host.assetUrl('相对路径') 生成与当前版本绑定的资源地址
   - DSH Web 可先用命令生成模板：dsh plugin --profile web exec dsh-yuyuan-m extension create <id> --name "<名称>"，再在模板上改；Desktop 请在上方实际定制目录创建文件，不要误改 Web profile

附件功能优先复用 DSH 自带的文件上传。扩展若需向输入框模拟文件拖放，dataTransfer 除了 files，还须有可迭代的 items（DataTransferItemList），文件项应提供 kind、type 和 getAsFile()；不能只拼一个 files 数组。原生 DataTransfer / DragEvent 可用时优先使用，并通过 items.add(file) 填充文件；还要验证 effectAllowed / dropEffect 能否按投递逻辑读写，不能只检查构造函数是否存在。不完整的 WebView 需要保留这些能力的兼容实现。dragover 接受或事件派发成功不代表附件已加入，须检查 DSH 输入框草稿中的附件与解码后的图片预览；不要用电脑端附件目录的文件数量或修改时间代替这项验证。

安全约束：
- host.mjs 拥有电脑用户的完整权限，绝不能放入不可信代码，也不要让手机端无条件执行任意命令
- in-process 的同步阻塞会卡住网关事件循环，超时不能打断；Worker 可约束 JavaScript 阻塞，但不是安全沙箱，不约束全部原生内存，也不回滚副作用。两种模式都应响应 signal，避免编写不可取消的同步循环
- Worker 终止后其他未完成调用会失败，已开始的操作不会自动重试。相同内容的停止实例需要操作者在电脑端“移动访问 → 扩展需要重启”中确认恢复；不要通过无意义改文件或自动重放原动作实现恢复
- 所有改动只限 $DSH_HOME/yuyuan-host/，不要动 DeepSeek Harness 源码

完成前请自检：
- 改动涉及 mobile.js 或扩展的 mobile.js / host.mjs 时，先做语法检查再保存（如 node --check <file>），确保没有语法错误
- 改动 DSH 现有界面后尽可能在实际手机页面核对效果；无法观察运行页面时，明确告诉用户尚未实测
- 创建或修改扩展后，确认 extension.json 的 schemaVersion 为 1、id 与目录名一致、且 id 只含小写字母数字和连字符
- 扩展的 host.mjs 若在完成前无法激活，先修正而不是留下损坏的扩展
- 完成后检查自己实际写入了哪些文件，向用户简要说明改了什么、手机端会有什么变化`;
//#endregion
//#region src/vps-deploy.ts
const FRP_VERSION = "0.70.1";
const SSH_TIMEOUT_MS = 3e5;
const LINUX_ARTIFACTS = Object.freeze({
	x64: Object.freeze({
		directory: `frp_${FRP_VERSION}_linux_amd64`,
		url: `https://github.com/fatedier/frp/releases/download/v${FRP_VERSION}/frp_${FRP_VERSION}_linux_amd64.tar.gz`,
		sha256: "333da23d1b9009d7c01638e9ba38cf4600f7d37d393f854e96ee1396adefa9a6"
	}),
	arm64: Object.freeze({
		directory: `frp_${FRP_VERSION}_linux_arm64`,
		url: `https://github.com/fatedier/frp/releases/download/v${FRP_VERSION}/frp_${FRP_VERSION}_linux_arm64.tar.gz`,
		sha256: "3990f396a9a490ee7f0e5f355287750ed41520064ed999eab443b5e9a78d773d"
	})
});
var VpsSshError = class extends Error {
	stdout;
	stderr;
	timedOut;
	exitCode;
	signal;
	constructor(message, stdout, stderr, options) {
		super(message, options);
		this.stdout = stdout;
		this.stderr = stderr;
		this.timedOut = options?.timedOut ?? false;
		this.exitCode = options?.exitCode;
		this.signal = options?.signal;
	}
};
function shellQuote(value) {
	return `'${value.replaceAll("'", "'\\''")}'`;
}
/**
* Reject loopback, private, and other non-routable IPv4 literals as VPS SSH
* targets. A self-hosted deployment always addresses a public server; the
* shared frpc settings stay permissive so local loopback test rigs keep working.
*/
function assertPublicSshTarget(serverAddress) {
	if (isIP(serverAddress) === 4 && !isGloballyRoutableIpv4(serverAddress)) throw new Error("vps_server_not_public");
}
/**
* Validate a VPS address for every operation that opens a network connection
* to it (scan, deploy, cleanup). IPv6 is unsupported by the SSH flow and
* loopback/private targets are never valid VPS endpoints.
*/
function validateVpsServerTarget(serverAddress) {
	const address = validateFrpServerAddress(serverAddress);
	if (isIP(address) !== 0 && address.includes(":")) throw new Error("vps_ipv6_ssh_not_supported");
	assertPublicSshTarget(address);
	return address;
}
function validSshUser(value) {
	if (typeof value !== "string" || value.length < 1 || value.length > 64 || !/^[a-z_][a-z0-9_.-]*[$]?$/iu.test(value)) throw new Error("vps_ssh_user_invalid");
	return value;
}
function validSshPort(value) {
	if (!Number.isSafeInteger(value) || Number(value) < 1 || Number(value) > 65535) throw new Error("vps_ssh_port_invalid");
	return Number(value);
}
function validSshKeyPath(value) {
	if (value === void 0 || value === "") return void 0;
	if (typeof value !== "string" || !isAbsolute(value) || value.length > 4096 || /[\u0000-\u001f\u007f]/u.test(value)) throw new Error("vps_ssh_key_invalid");
	return resolve(value);
}
function parseVpsDeploymentInput(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("vps_deploy_input_invalid");
	const record = value;
	if (Reflect.ownKeys(record).some((key) => ![
		"sshUser",
		"sshPort",
		"sshKeyPath",
		"hostFingerprints"
	].includes(String(key)))) throw new Error("vps_deploy_input_invalid");
	const sshKeyPath = validSshKeyPath(record.sshKeyPath);
	return Object.freeze({
		sshUser: validSshUser(record.sshUser),
		sshPort: validSshPort(record.sshPort),
		...sshKeyPath === void 0 ? {} : { sshKeyPath },
		hostFingerprints: Object.freeze(parseVpsHostFingerprints(record.hostFingerprints))
	});
}
/** Validate user-confirmed SHA256 host-key fingerprints (`SHA256:…`). */
function parseVpsHostFingerprints(value) {
	if (!Array.isArray(value) || value.length < 1 || value.length > 8) throw new Error("vps_host_key_unconfirmed");
	const fingerprints = [];
	for (const entry of value) {
		if (typeof entry !== "string" || !/^SHA256:[A-Za-z0-9+/]{40,60}={0,2}$/u.test(entry) || entry.length > 96) throw new Error("vps_host_key_unconfirmed");
		fingerprints.push(entry);
	}
	return [...new Set(fingerprints)];
}
const SUPPORTED_HOST_KEY_TYPES = /* @__PURE__ */ new Set([
	"ssh-rsa",
	"ecdsa-sha2-nistp256",
	"ecdsa-sha2-nistp384",
	"ecdsa-sha2-nistp521",
	"ssh-ed25519"
]);
/** Format a raw host public key the way OpenSSH displays it (`SHA256:…` without padding). */
function fingerprintHostPublicKey(keyType, base64Key) {
	if (!SUPPORTED_HOST_KEY_TYPES.has(keyType)) throw new Error("vps_host_key_unsupported_type");
	if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(base64Key) || base64Key.length < 24 || base64Key.length > 1024) throw new Error("vps_host_key_invalid");
	const raw = Buffer.from(base64Key, "base64");
	if (raw.length < 16 || raw.length > 768) throw new Error("vps_host_key_invalid");
	return `SHA256:${createHash("sha256").update(raw).digest("base64").replace(/=+$/u, "")}`;
}
function parseKeyscanOutput(output) {
	const keys = [];
	for (const line of output.split(/\r?\n/u)) {
		const trimmed = line.trim();
		if (trimmed === "" || trimmed.startsWith("#")) continue;
		const match = /^(?:\S+\s+)?(ssh-rsa|ecdsa-sha2-nistp\d+|ssh-ed25519)\s+([A-Za-z0-9+/]+={0,2})(\s|$)/u.exec(trimmed);
		if (match?.[1] === void 0 || match[2] === void 0) throw new Error("vps_host_key_invalid");
		keys.push({
			keyType: match[1],
			base64Key: match[2]
		});
	}
	return keys;
}
/** Base SSH options shared by long deployment sessions. Keepalives survive NAT
*  middleboxes during minute-long apt/pip phases; host identity stays pinned. */
function sshSessionOptions(knownHostsFile) {
	return [
		"-o",
		"BatchMode=yes",
		"-o",
		"ConnectTimeout=15",
		"-o",
		"ServerAliveInterval=15",
		"-o",
		"ServerAliveCountMax=8",
		"-o",
		"StrictHostKeyChecking=yes",
		`-o UserKnownHostsFile=${knownHostsFile}`
	];
}
/** Recognize usable public-key scan output without authenticating to the server. */
function tryParseKeyscanOutput(output) {
	try {
		return parseKeyscanOutput(output);
	} catch {
		return;
	}
}
async function gitBundledKeyscan() {
	if (process.platform !== "win32") return void 0;
	const programFiles = process.env["ProgramFiles"] ?? "C:\\Program Files";
	const candidate = join(programFiles, "Git", "usr", "bin", "ssh-keyscan.exe");
	try {
		if (!(await lstat(candidate)).isFile()) return void 0;
	} catch {
		return;
	}
	return candidate;
}
async function defaultRunKeyscan(input, serverAddress) {
	const keyscan = process.platform === "win32" ? "ssh-keyscan.exe" : "ssh-keyscan";
	const args = [
		"-T",
		"10",
		"-p",
		String(input.sshPort),
		"-t",
		"rsa,ecdsa,ed25519",
		serverAddress
	];
	const first = await runProcess(keyscan, args, void 0, 3e4).catch(() => void 0);
	if (first !== void 0 && tryParseKeyscanOutput(first.stdout)?.length) return first.stdout;
	const bundled = await gitBundledKeyscan();
	if (bundled !== void 0) {
		const second = await runProcess(bundled, args, void 0, 3e4).catch(() => void 0);
		if (second !== void 0 && tryParseKeyscanOutput(second.stdout)?.length) return second.stdout;
	}
	return first?.stdout ?? "";
}
/** Obtain public host keys without using a private key, agent or unverified authenticated connection. */
async function scanHostKeys(input, serverAddress, options) {
	const runKeyscan = options.runKeyscan ?? defaultRunKeyscan;
	let scanned;
	try {
		scanned = await runKeyscan({
			sshUser: input.sshUser,
			sshPort: input.sshPort
		}, serverAddress);
	} catch (error) {
		throw new Error("vps_host_key_unavailable", { cause: error });
	}
	if (parseKeyscanOutput(scanned).length === 0) throw new Error("vps_host_key_unavailable");
	return scanned;
}
/**
* Fetch the server's current host keys and return them with OpenSSH-style
* fingerprints for the user to confirm out of band (for example against the
* VPS console) before any destructive or authenticated deployment step.
*/
async function fetchVpsHostKeys(serverAddress, input, options = {}) {
	const address = validateVpsServerTarget(serverAddress);
	const keys = parseKeyscanOutput(await scanHostKeys({
		sshUser: validSshUser(input.sshUser),
		sshPort: validSshPort(input.sshPort),
		sshKeyPath: input.sshKeyPath
	}, address, options));
	if (keys.length === 0) throw new Error("vps_host_key_unavailable");
	const seen = /* @__PURE__ */ new Set();
	const hostKeys = [];
	for (const key of keys) {
		const fingerprint = fingerprintHostPublicKey(key.keyType, key.base64Key);
		if (seen.has(fingerprint)) continue;
		seen.add(fingerprint);
		hostKeys.push(Object.freeze({
			keyType: key.keyType,
			fingerprint
		}));
	}
	options.log?.("host-keys-fetched", {
		serverAddress: address,
		keyTypes: hostKeys.length
	});
	return Object.freeze(hostKeys);
}
/**
* Verify that every host key the server currently presents was confirmed by the
* user, then return a pinned known_hosts body. Fails closed on rotation,
* replacement, or unexpected extra keys.
*/
function buildPinnedKnownHosts(serverAddress, sshPort, keyscanOutput, confirmedFingerprints) {
	const address = validateFrpServerAddress(serverAddress);
	const port = validSshPort(sshPort);
	const confirmed = new Set(parseVpsHostFingerprints([...confirmedFingerprints]));
	const keys = parseKeyscanOutput(keyscanOutput);
	if (keys.length === 0) throw new Error("vps_host_key_unavailable");
	const host = port === 22 ? address : `[${address}]:${port}`;
	const lines = [];
	for (const key of keys) {
		const fingerprint = fingerprintHostPublicKey(key.keyType, key.base64Key);
		if (!confirmed.has(fingerprint)) throw new Error("vps_host_key_mismatch");
		lines.push(`${host} ${key.keyType} ${key.base64Key}`);
	}
	return `${lines.join("\n")}\n`;
}
function safeOutput(value, token) {
	return (token === "" ? value : value.replaceAll(token, "<redacted>")).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "").slice(0, 8192).trim();
}
function parseChecks(stdout, stderr, token) {
	const checks = [];
	for (const line of stdout.split(/\r?\n/u)) {
		const match = /^DSH_MOBILE_CHECK\s+([a-z0-9_-]+)\s+(ok|warning|error)\s+(.+)$/iu.exec(line);
		if (match !== null) checks.push(Object.freeze({
			id: match[1],
			status: match[2].toLowerCase(),
			detail: safeOutput(match[3], token)
		}));
	}
	if (checks.length === 0 && stderr.trim() !== "") checks.push(Object.freeze({
		id: "remote-command",
		status: "error",
		detail: safeOutput(stderr, token) || "VPS 返回了未分类错误。"
	}));
	return Object.freeze(checks);
}
/**
* One-line failure detail for transport-level failures: prefer the failed
* remote check, otherwise use the last stderr line (a `set -eu` abort has no
* check line) instead of dumping the whole transcript into the UI.
*/
function failureDetail(stdout, stderr, token) {
	const failed = parseChecks(`${stdout}\n${stderr}`, "", token).find((check) => check.status === "error");
	if (failed !== void 0) return failed.detail;
	for (const stream of [stderr, stdout]) {
		const lines = stream.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line !== "");
		const last = lines[lines.length - 1];
		if (last !== void 0) return safeOutput(last, token);
	}
	return "";
}
function deploymentScript(settings) {
	const amd64 = LINUX_ARTIFACTS.x64;
	const arm64 = LINUX_ARTIFACTS.arm64;
	const config = [
		"bindAddr = \"0.0.0.0\"",
		`bindPort = ${String(settings.serverPort)}`,
		"proxyBindAddr = \"127.0.0.1\"",
		"vhostHTTPPort = 7080",
		"auth.method = \"token\"",
		`auth.token = ${JSON.stringify(settings.token)}`,
		""
	].join("\n");
	const publicHost = new URL(settings.publicOrigin).hostname;
	const publicIp = isGloballyRoutableIpv4(publicHost);
	const caddySite = createCaddySite(publicHost);
	const caddySnippet = `${FRP_CADDY_SNIPPET_MARKER}\n${caddySite.trimEnd()}\n`;
	const ipCertificateSetup = publicIp ? `
export DEBIAN_FRONTEND=noninteractive
apt-get install -y python3-venv
if [ ! -x /opt/dsh-mobile/certbot-venv/bin/certbot ]; then
  python3 -m venv /opt/dsh-mobile/certbot-venv
  /opt/dsh-mobile/certbot-venv/bin/pip install --disable-pip-version-check 'certbot==5.8.0'
fi
systemctl stop caddy.service || true
if ! /opt/dsh-mobile/certbot-venv/bin/certbot certonly --standalone --preferred-profile shortlived --ip-address ${publicHost} --agree-tos --register-unsafely-without-email --non-interactive --keep-until-expiring; then
  systemctl start caddy.service || true
  fail "公网 IP HTTPS 证书申请失败；请确认 80/tcp 可从公网访问。"
fi
install -d -m 0750 -o caddy -g caddy /var/lib/caddy/dsh-mobile-certs
install -m 0640 -o caddy -g caddy /etc/letsencrypt/live/${publicHost}/fullchain.pem /var/lib/caddy/dsh-mobile-certs/fullchain.pem
install -m 0640 -o caddy -g caddy /etc/letsencrypt/live/${publicHost}/privkey.pem /var/lib/caddy/dsh-mobile-certs/privkey.pem
cat > /usr/local/sbin/dsh-mobile-cert-renew <<'DSH_MOBILE_CERT_RENEW'
#!/bin/sh
set -eu
systemctl stop caddy.service
trap 'systemctl start caddy.service' EXIT
/opt/dsh-mobile/certbot-venv/bin/certbot renew --cert-name ${publicHost} --preferred-profile shortlived --non-interactive
install -d -m 0750 -o caddy -g caddy /var/lib/caddy/dsh-mobile-certs
install -m 0640 -o caddy -g caddy /etc/letsencrypt/live/${publicHost}/fullchain.pem /var/lib/caddy/dsh-mobile-certs/fullchain.pem
install -m 0640 -o caddy -g caddy /etc/letsencrypt/live/${publicHost}/privkey.pem /var/lib/caddy/dsh-mobile-certs/privkey.pem
DSH_MOBILE_CERT_RENEW
chmod 0755 /usr/local/sbin/dsh-mobile-cert-renew
cat > /etc/systemd/system/dsh-mobile-cert-renew.service <<'DSH_MOBILE_CERT_SERVICE'
[Unit]
Description=Renew DSH Mobile public IP TLS certificate
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/dsh-mobile-cert-renew
DSH_MOBILE_CERT_SERVICE
cat > /etc/systemd/system/dsh-mobile-cert-renew.timer <<'DSH_MOBILE_CERT_TIMER'
[Unit]
Description=Daily DSH Mobile public IP TLS certificate renewal check

[Timer]
OnCalendar=daily
RandomizedDelaySec=2h
Persistent=true
Unit=dsh-mobile-cert-renew.service

[Install]
WantedBy=timers.target
DSH_MOBILE_CERT_TIMER
check certificate ok "Let's Encrypt 公网 IP 证书已安装并启用每日自动续期。"
` : "";
	return `#!/bin/sh
set -eu
umask 077

fail() { echo "DSH_MOBILE_CHECK remote-command error $1" >&2; exit 1; }
check() { echo "DSH_MOBILE_CHECK $1 $2 $3"; }

# Serialize concurrent deploys: two writers racing sed -i on the Caddyfile
# can duplicate the import line and break validation. Uninstall takes the
# same lock, so deploy and cleanup also exclude each other.
if command -v flock >/dev/null 2>&1; then
  exec 9>/tmp/dsh-mobile-deploy.lock
  flock -n 9 || fail "已有部署或清理正在进行，请稍后再试。"
fi

[ "$(id -u)" = "0" ] || fail "请使用 root SSH 账号。"
command -v systemctl >/dev/null 2>&1 || fail "VPS 不支持 systemd。"
command -v tar >/dev/null 2>&1 || fail "VPS 缺少 tar。"
command -v curl >/dev/null 2>&1 || fail "VPS 缺少 curl。"
command -v sha256sum >/dev/null 2>&1 || fail "VPS 缺少 sha256sum。"
command -v useradd >/dev/null 2>&1 || fail "VPS 缺少 useradd。"

if [ -r /etc/os-release ]; then . /etc/os-release; else fail "无法识别 VPS 系统。"; fi
case "\${ID:-}" in
  debian|ubuntu) ;;
  *) fail "首版 VPS 部署只支持 Debian/Ubuntu。" ;;
esac
check os ok "\${PRETTY_NAME:-Debian/Ubuntu}"

if command -v ss >/dev/null 2>&1 && ss -ltnH | awk '{print $4}' | grep -Eq '(^|:)${String(settings.serverPort)}$'; then
  systemctl is-active --quiet dsh-mobile-frps.service || fail "端口 ${String(settings.serverPort)} 已被占用。"
fi

if ! command -v caddy >/dev/null 2>&1; then
  export DEBIAN_FRONTEND=noninteractive
  # A previous interrupted run may have left these files unreadable because
  # the deployment uses umask 077. APT reads repositories as the _apt user.
  chmod 0644 /usr/share/keyrings/caddy-stable-archive-keyring.gpg 2>/dev/null || true
  chmod 0644 /etc/apt/sources.list.d/caddy-stable.list 2>/dev/null || true
  apt-get update
  apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl gnupg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' -o /etc/apt/sources.list.d/caddy-stable.list
  chmod 0644 /usr/share/keyrings/caddy-stable-archive-keyring.gpg /etc/apt/sources.list.d/caddy-stable.list
  apt-get update
  apt-get install -y caddy
fi
check caddy ok "Caddy 已安装。"

# The site lives in our own snippet file; the main Caddyfile only gains one
# import line, so existing user content is never rewritten or merged.
caddy_import='${FRP_CADDY_IMPORT_LINE}'
install -d -m 0755 /etc/caddy
caddyfile_ready=false
if [ ! -e /etc/caddy/Caddyfile ]; then
  printf '%s\n' "$caddy_import" > /etc/caddy/Caddyfile
  chmod 0644 /etc/caddy/Caddyfile
  caddyfile_ready=true
elif grep -Eq '^[[:space:]]*import[[:space:]]+/etc/caddy/dsh-mobile-dsh\.caddy([[:space:]]|$)' /etc/caddy/Caddyfile; then
  # The snippet may carry global options (IP mode default_sni), which must
  # precede all site blocks after import inlining: rebuild the file with a
  # single import on top. Removal uses grep -v with the exact gate pattern
  # above (not sed -i, whose in-place delete proved unreliable here), and the
  # result is verified to carry exactly one import before replacing the file.
  {
    printf '%s\n' "$caddy_import"
    grep -Ev '^[[:space:]]*import[[:space:]]+/etc/caddy/dsh-mobile-dsh\.caddy([[:space:]]|$)' /etc/caddy/Caddyfile || true
  } > /etc/caddy/Caddyfile.dsh-new
  [ "$(grep -Ec '^[[:space:]]*import[[:space:]]+/etc/caddy/dsh-mobile-dsh\.caddy([[:space:]]|$)' /etc/caddy/Caddyfile.dsh-new)" = 1 ] \
    || fail "Caddyfile import 整理失败，未做任何修改。"
  cat /etc/caddy/Caddyfile.dsh-new > /etc/caddy/Caddyfile
  rm -f /etc/caddy/Caddyfile.dsh-new
  chmod 0644 /etc/caddy/Caddyfile
  caddyfile_ready=true
elif [ ! -s /etc/caddy/Caddyfile ]; then
  printf '%s\n' "$caddy_import" > /etc/caddy/Caddyfile
  chmod 0644 /etc/caddy/Caddyfile
  caddyfile_ready=true
elif grep -q '^# DSH Mobile removed its site' /etc/caddy/Caddyfile; then
  # Leftover placeholder from our own uninstall: drop only that line, then
  # ensure the import exists exactly once (same grep -v + count discipline).
  grep -Ev '^# DSH Mobile removed its site.*$' /etc/caddy/Caddyfile > /etc/caddy/Caddyfile.dsh-new || true
  grep -Eq '^[[:space:]]*import[[:space:]]+/etc/caddy/dsh-mobile-dsh\.caddy([[:space:]]|$)' /etc/caddy/Caddyfile.dsh-new \
    || printf '%s\n' "$caddy_import" >> /etc/caddy/Caddyfile.dsh-new
  [ "$(grep -Ec '^[[:space:]]*import[[:space:]]+/etc/caddy/dsh-mobile-dsh\.caddy([[:space:]]|$)' /etc/caddy/Caddyfile.dsh-new)" = 1 ] \
    || fail "Caddyfile import 整理失败，未做任何修改。"
  cat /etc/caddy/Caddyfile.dsh-new > /etc/caddy/Caddyfile
  rm -f /etc/caddy/Caddyfile.dsh-new
  chmod 0644 /etc/caddy/Caddyfile
  caddyfile_ready=true
else
  caddy_hash="$(sha256sum /etc/caddy/Caddyfile | awk '{print $1}')"
  if [ "$caddy_hash" = '66177d46fa761acb07208065db9b0274cb1b12c02ac43b9bfc9857b698b1ccfe' ]; then
    printf '%s\n' "$caddy_import" > /etc/caddy/Caddyfile
    chmod 0644 /etc/caddy/Caddyfile
    caddyfile_ready=true
  fi
fi
if [ "$caddyfile_ready" != true ]; then
  fail "已有 Caddyfile，请先备份，然后加一行 ${FRP_CADDY_IMPORT_LINE}，或手动合并站点。"
fi

${ipCertificateSetup}

arch="$(uname -m)"
case "$arch" in
  x86_64|amd64) url=${shellQuote(amd64.url)}; expected=${shellQuote(amd64.sha256)}; directory=${shellQuote(amd64.directory)} ;;
  aarch64|arm64) url=${shellQuote(arm64.url)}; expected=${shellQuote(arm64.sha256)}; directory=${shellQuote(arm64.directory)} ;;
  *) fail "只支持 Linux x86_64 和 arm64。" ;;
esac

tmp="$(mktemp -d /tmp/dsh-mobile-frp.XXXXXX)"
cleanup() { rm -rf "$tmp"; [ -z "\${DSH_MOBILE_FRP_ARCHIVE:-}" ] || rm -f "$DSH_MOBILE_FRP_ARCHIVE"; }
trap cleanup EXIT HUP INT TERM
archive="$tmp/frp.tar.gz"
if [ -n "\${DSH_MOBILE_FRP_ARCHIVE:-}" ]; then
  [ -f "$DSH_MOBILE_FRP_ARCHIVE" ] || fail "上传的 frps 安装包不存在。"
  cp "$DSH_MOBILE_FRP_ARCHIVE" "$archive"
else
  curl --fail --location --proto '=https' --tlsv1.2 --output "$archive" "$url"
fi
actual="$(sha256sum "$archive" | awk '{print $1}')"
[ "$actual" = "$expected" ] || fail "frps 下载校验失败。"
tar -xzf "$archive" -C "$tmp" "$directory/frps"

install -d -m 0755 /usr/local/libexec/dsh-mobile/frp/${FRP_VERSION}
install -m 0755 "$tmp/$directory/frps" /usr/local/libexec/dsh-mobile/frp/${FRP_VERSION}/frps
# The account must exist before anything references its group below.
dsh_mobile_created=false
if ! id -u dsh-mobile >/dev/null 2>&1; then
  useradd --system --home-dir /nonexistent --shell /usr/sbin/nologin --no-create-home dsh-mobile
  dsh_mobile_created=true
fi
install -d -m 0750 -o root -g dsh-mobile /etc/dsh-mobile
if [ "$dsh_mobile_created" = true ]; then
  # Ownership record: uninstall removes the account only when this deployment created it.
  touch /etc/dsh-mobile/.owns-account
  check account ok "已创建 dsh-mobile 系统用户。"
else
  check account ok "复用已有的 dsh-mobile 系统用户（卸载时将保留）。"
fi
cat > /etc/dsh-mobile/frps.toml <<'DSH_MOBILE_FRPS_CONFIG'
${config}DSH_MOBILE_FRPS_CONFIG
chown root:dsh-mobile /etc/dsh-mobile/frps.toml
chmod 0640 /etc/dsh-mobile/frps.toml

cat > /etc/systemd/system/dsh-mobile-frps.service <<'DSH_MOBILE_FRPS_UNIT'
[Unit]
Description=DSH Mobile self-hosted FRP server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=dsh-mobile
Group=dsh-mobile
ExecStart=/usr/local/libexec/dsh-mobile/frp/${FRP_VERSION}/frps -c /etc/dsh-mobile/frps.toml
Restart=on-failure
RestartSec=5s
NoNewPrivileges=true
PrivateTmp=true
ProtectHome=true
ProtectSystem=strict

[Install]
WantedBy=multi-user.target
DSH_MOBILE_FRPS_UNIT

cat > ${FRP_CADDY_SNIPPET_PATH} <<'DSH_MOBILE_CADDY_SNIPPET'
${caddySnippet}DSH_MOBILE_CADDY_SNIPPET
chmod 0644 ${FRP_CADDY_SNIPPET_PATH}
caddy validate --config /etc/caddy/Caddyfile
systemctl daemon-reload
# Restart (not just start) so a redeploy over a running previous generation
# actually picks up the new frps token and config instead of keeping the old
# process alive with stale credentials.
systemctl enable dsh-mobile-frps.service
systemctl restart dsh-mobile-frps.service
systemctl enable --now caddy.service
${publicIp ? "systemctl enable --now dsh-mobile-cert-renew.timer" : ""}
systemctl reload caddy.service || systemctl restart caddy.service

if command -v ufw >/dev/null 2>&1 && ufw status | grep -q '^Status: active'; then
  ufw allow ${String(settings.serverPort)}/tcp comment 'DSH Mobile FRP control' >/dev/null
  ufw allow 80/tcp comment 'DSH Mobile HTTPS redirect' >/dev/null
  ufw allow 443/tcp comment 'DSH Mobile HTTPS' >/dev/null
  check firewall ok "UFW 已放行 FRP 控制端口和 HTTPS。"
else
  check firewall warning "未修改系统防火墙；请确认 ${String(settings.serverPort)}/tcp、80/tcp、443/tcp 已放行。"
fi

systemctl is-active --quiet dsh-mobile-frps.service || fail "frps 服务启动失败。"
systemctl is-active --quiet caddy.service || fail "Caddy 服务启动失败。"
check frps ok "frps ${FRP_VERSION} 已启动，7080 仅绑定回环地址。"
check caddy ok "Caddy 已加载 ${publicHost}。"
echo DSH_MOBILE_DEPLOYMENT_OK
`;
}
/** Run one owned SSH/transfer utility; reject only after its process and stdio have closed. */
async function runVpsProcess(command, args, stdin, timeoutMs = SSH_TIMEOUT_MS) {
	return new Promise((resolveRun, rejectRun) => {
		const child = spawn(command, args, {
			windowsHide: true,
			stdio: [
				"pipe",
				"pipe",
				"pipe"
			]
		});
		let stdout = "";
		let stderr = "";
		const append = (current, chunk) => `${current}${chunk.toString("utf8")}`.slice(-98304);
		let timedOut = false;
		let failure;
		let failureCode = "vps_ssh_unavailable";
		let forceTimer;
		const terminate = () => {
			child.kill();
			forceTimer ??= setTimeout(() => {
				if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
				child.stdin.destroy();
				child.stdout.destroy();
				child.stderr.destroy();
			}, 1e3);
			forceTimer.unref();
		};
		const timer = setTimeout(() => {
			timedOut = true;
			terminate();
		}, timeoutMs);
		timer.unref();
		child.stdout.on("data", (chunk) => {
			stdout = append(stdout, Buffer.from(chunk));
		});
		child.stderr.on("data", (chunk) => {
			stderr = append(stderr, Buffer.from(chunk));
		});
		child.once("error", (error) => {
			failure = error;
		});
		child.stdin.on("error", (error) => {
			failure = error;
			failureCode = "vps_ssh_input_failed";
			terminate();
		});
		const failedOutput = (error) => {
			failure = error;
			failureCode = "vps_ssh_transport_failed";
			terminate();
		};
		child.stdout.on("error", failedOutput);
		child.stderr.on("error", failedOutput);
		child.once("close", (code, signal) => {
			clearTimeout(timer);
			if (forceTimer !== void 0) clearTimeout(forceTimer);
			const facts = {
				timedOut,
				exitCode: code,
				signal,
				...failure === void 0 ? {} : { cause: failure }
			};
			if (timedOut) rejectRun(new VpsSshError("vps_ssh_timeout", stdout, stderr, facts));
			else if (failure !== void 0) rejectRun(new VpsSshError(child.pid === void 0 ? "vps_ssh_unavailable" : failureCode, stdout, stderr, facts));
			else if (code !== 0) rejectRun(new VpsSshError(stderr.includes("Permission denied") ? "vps_ssh_auth_failed" : "vps_deploy_failed", stdout, stderr, facts));
			else resolveRun({
				stdout,
				stderr
			});
		});
		child.stdin.end(stdin, "utf8");
	});
}
const runProcess = runVpsProcess;
async function downloadArtifact(artifact, file) {
	const curl = process.platform === "win32" ? "curl.exe" : "curl";
	await runProcess(curl, [
		...process.platform === "win32" ? ["--ipv4"] : [],
		"--fail",
		"--location",
		"--silent",
		"--show-error",
		"--connect-timeout",
		"15",
		"--max-time",
		"180",
		"--proto",
		"=https",
		"--tlsv1.2",
		"--output",
		file,
		artifact.url
	], void 0, 2e5);
	const bytes = await readFile(file);
	if (createHash("sha256").update(bytes).digest("hex") !== artifact.sha256) throw new Error("vps_download_hash_mismatch");
	return bytes.byteLength;
}
async function defaultRunSsh(input, serverAddress, script, knownHostsFile, log) {
	const ssh = process.platform === "win32" ? "ssh.exe" : "ssh";
	const scp = process.platform === "win32" ? "scp.exe" : "scp";
	const common = sshSessionOptions(knownHostsFile);
	if (input.sshKeyPath !== void 0) common.push("-i", input.sshKeyPath);
	const target = `${input.sshUser}@${serverAddress}`;
	const architecture = (await runProcess(ssh, [
		...common,
		"-p",
		String(input.sshPort),
		target,
		"uname -m"
	])).stdout.trim();
	const artifact = architecture === "x86_64" || architecture === "amd64" ? LINUX_ARTIFACTS.x64 : architecture === "aarch64" || architecture === "arm64" ? LINUX_ARTIFACTS.arm64 : void 0;
	if (artifact === void 0) throw new Error("vps_arch_unsupported");
	log?.("architecture", { architecture });
	const localDirectory = await mkdtemp(join(tmpdir(), "dsh-mobile-frp-"));
	const localArchive = join(localDirectory, "frp.tar.gz");
	const remoteArchive = `/tmp/dsh-mobile-frp-${randomBytes(12).toString("hex")}.tar.gz`;
	try {
		log?.("download-start", {
			source: "local",
			architecture
		});
		const bytes = await downloadArtifact(artifact, localArchive);
		log?.("download-complete", {
			source: "local",
			bytes
		});
		const scpResult = await runProcess(scp, [
			...common,
			"-P",
			String(input.sshPort),
			localArchive,
			`${target}:${remoteArchive}`
		]);
		log?.("upload-complete", {
			bytes,
			stderrBytes: Buffer.byteLength(scpResult.stderr)
		});
		const remoteCommand = input.sshUser === "root" ? `env DSH_MOBILE_FRP_ARCHIVE=${shellQuote(remoteArchive)} sh -s` : `sudo -n env DSH_MOBILE_FRP_ARCHIVE=${shellQuote(remoteArchive)} sh -s`;
		return await runProcess(ssh, [
			...common,
			"-p",
			String(input.sshPort),
			target,
			remoteCommand
		], script);
	} finally {
		await rm(localDirectory, {
			recursive: true,
			force: true
		});
	}
}
async function deployVps(settings, input, options = {}) {
	const serverPort = validateFrpServerPort(settings.serverPort);
	const token = validateFrpToken(settings.token);
	const publicOrigin = validateFrpPublicOrigin(settings.publicOrigin);
	const serverAddress = validateVpsServerTarget(settings.serverAddress);
	const parsedInput = parseVpsDeploymentInput(input);
	if (parsedInput.sshKeyPath !== void 0) {
		const entry = await lstat(parsedInput.sshKeyPath).catch(() => void 0);
		if (entry === void 0 || !entry.isFile() || entry.isSymbolicLink()) throw new Error("vps_ssh_key_invalid");
	}
	const keyscanOutput = await scanHostKeys({
		sshUser: parsedInput.sshUser,
		sshPort: parsedInput.sshPort,
		sshKeyPath: parsedInput.sshKeyPath
	}, serverAddress, options);
	const knownHostsBody = buildPinnedKnownHosts(serverAddress, parsedInput.sshPort, keyscanOutput, parsedInput.hostFingerprints);
	options.log?.("host-keys-verified", { serverAddress });
	const runSsh = options.runSsh ?? (async (sshInput, host, scriptBody) => {
		const workDirectory = await mkdtemp(join(tmpdir(), "dsh-mobile-known-hosts-"));
		try {
			const knownHostsFile = join(workDirectory, "known_hosts");
			await writeFile(knownHostsFile, knownHostsBody, {
				encoding: "utf8",
				mode: 384
			});
			return await defaultRunSsh(sshInput, host, scriptBody, knownHostsFile, options.log);
		} finally {
			await rm(workDirectory, {
				recursive: true,
				force: true
			});
		}
	});
	options.log?.("validated", {
		serverAddress,
		serverPort,
		publicOrigin,
		sshUser: parsedInput.sshUser,
		sshPort: parsedInput.sshPort,
		keyProvided: parsedInput.sshKeyPath !== void 0
	});
	let result;
	try {
		options.log?.("ssh-start", {
			serverAddress,
			sshPort: parsedInput.sshPort
		});
		result = await runSsh(parsedInput, serverAddress, deploymentScript({
			...settings,
			serverAddress,
			serverPort,
			token,
			publicOrigin
		}));
		options.log?.("ssh-complete", {
			stdoutBytes: Buffer.byteLength(result.stdout),
			stderrBytes: Buffer.byteLength(result.stderr)
		});
	} catch (error) {
		if (error instanceof VpsSshError) {
			const detail = failureDetail(error.stdout, error.stderr, token);
			options.log?.("ssh-failed", {
				code: error.message,
				detail: detail || "no remote output"
			});
			throw new Error(detail === "" ? error.message : `${error.message}:${detail}`, { cause: error });
		}
		options.log?.("ssh-failed", { code: error instanceof Error ? error.message : "unknown" });
		throw error;
	}
	const checks = parseChecks(result.stdout, result.stderr, token);
	for (const check of checks) options.log?.("remote-check", {
		id: check.id,
		status: check.status,
		detail: check.detail
	});
	if (!result.stdout.includes("DSH_MOBILE_DEPLOYMENT_OK")) {
		if (checks.length === 0) throw new Error("vps_deploy_failed");
		throw new Error(`vps_deploy_failed:${checks.map((check) => check.detail).join(" ")}`);
	}
	return Object.freeze({
		version: 1,
		deployed: true,
		serverAddress,
		publicOrigin,
		checks
	});
}
function validCertName(value) {
	if (value === void 0 || value === "") return void 0;
	if (typeof value !== "string" || value.length > 253 || !/^[a-z0-9.-]+$/u.test(value)) throw new Error("vps_cert_name_invalid");
	return value.toLowerCase();
}
/**
* Build a reviewable uninstall script that removes only DSH Mobile-owned
* server artifacts: its systemd units, config, binaries, venv, renew helper,
* managed Caddy site, owned UFW rules, and optionally its IP certificate.
* Existing non-DSH-Mobile Caddy content and firewall rules are never touched.
*/
function createVpsUninstallScript(input) {
	const serverPort = validateFrpServerPort(input.serverPort);
	const certName = validCertName(input.certName);
	return `#!/bin/sh
# DSH Mobile VPS uninstall. Review before running: only files, services, and
# firewall rules created by the DSH Mobile deployment are removed.
set -eu
umask 077

fail() { echo "DSH_MOBILE_CHECK remote-command error $1" >&2; exit 1; }
check() { echo "DSH_MOBILE_CHECK $1 $2 $3"; }

# Same lock as the deploy script: cleanup and deployment exclude each other
# so their Caddyfile surgeries never interleave.
if command -v flock >/dev/null 2>&1; then
  exec 9>/tmp/dsh-mobile-deploy.lock
  flock -n 9 || fail "已有部署或清理正在进行，请稍后再试。"
fi

[ "$(id -u)" = "0" ] || fail "请使用 root SSH 账号。"
command -v systemctl >/dev/null 2>&1 || fail "VPS 不支持 systemd。"

# Ownership is decided before deleting anything: only an account created by a
# DSH Mobile deployment (marker written at useradd time) may be removed below.
owns_account=false
if [ -f /etc/dsh-mobile/.owns-account ]; then owns_account=true; fi

systemctl disable --now dsh-mobile-cert-renew.timer >/dev/null 2>&1 || true
systemctl disable --now dsh-mobile-frps.service >/dev/null 2>&1 || true
rm -f /etc/systemd/system/dsh-mobile-frps.service
rm -f /etc/systemd/system/dsh-mobile-cert-renew.service
rm -f /etc/systemd/system/dsh-mobile-cert-renew.timer
systemctl daemon-reload
check services ok "已停止并删除 dsh-mobile-frps 服务与证书续期定时器。"
${certName === void 0 ? "" : `
if [ -x /opt/dsh-mobile/certbot-venv/bin/certbot ]; then
  /opt/dsh-mobile/certbot-venv/bin/certbot delete --cert-name ${shellQuote(certName)} --non-interactive || true
fi
`}
rm -rf /etc/dsh-mobile
rm -rf /usr/local/libexec/dsh-mobile
rm -rf /opt/dsh-mobile/certbot-venv
rm -f /usr/local/sbin/dsh-mobile-cert-renew
rm -rf /var/lib/caddy/dsh-mobile-certs
rm -f ${FRP_CADDY_SNIPPET_PATH}
check files ok "已删除 DSH Mobile 配置、二进制与证书文件。"

if grep -Eq '^[[:space:]]*import[[:space:]]+/etc/caddy/dsh-mobile-dsh\.caddy([[:space:]]|$)' /etc/caddy/Caddyfile 2>/dev/null; then
  # Rebuild without our import line (grep -v with the gate pattern, verified
  # to remove every copy), keeping all user content byte-identical otherwise.
  grep -Ev '^[[:space:]]*import[[:space:]]+/etc/caddy/dsh-mobile-dsh\.caddy([[:space:]]|$)' /etc/caddy/Caddyfile > /etc/caddy/Caddyfile.dsh-new || true
  if grep -Eq '^[[:space:]]*import[[:space:]]+/etc/caddy/dsh-mobile-dsh\.caddy([[:space:]]|$)' /etc/caddy/Caddyfile.dsh-new; then
    rm -f /etc/caddy/Caddyfile.dsh-new
    fail "Caddyfile import 移除失败，未做任何修改。"
  fi
  cat /etc/caddy/Caddyfile.dsh-new > /etc/caddy/Caddyfile
  rm -f /etc/caddy/Caddyfile.dsh-new
  if [ ! -s /etc/caddy/Caddyfile ]; then
    printf '# DSH Mobile removed its site; the remaining Caddyfile was empty.\n' > /etc/caddy/Caddyfile
    chmod 0644 /etc/caddy/Caddyfile
  fi
  if command -v caddy >/dev/null 2>&1; then
    caddy validate --config /etc/caddy/Caddyfile && systemctl reload caddy.service || systemctl restart caddy.service || true
  fi
  check caddy ok "已移除 DSH Mobile 站点引入；其余 Caddy 配置保持原样。"
elif [ -f /etc/caddy/Caddyfile ] && grep -q '^# Managed by DSH Mobile$' /etc/caddy/Caddyfile; then
  # A legacy marker does not establish ownership of subsequently added sites.
  check caddy warning "已保留旧版 Caddyfile；请手动移除 DSH Mobile 站点，不要删除其他站点。"
else
  check caddy ok "Caddyfile 非 DSH Mobile 管理，保持原样。"
fi

if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q '^Status: active'; then
  for rule in $(ufw status numbered 2>/dev/null | grep 'DSH Mobile' | sed -E 's/^\\[ *([0-9]+)\\].*/\\1/' | sort -rn); do
    yes | ufw delete "$rule" >/dev/null 2>&1 || true
  done
  check firewall ok "已删除带 DSH Mobile 标记的 UFW 规则（FRP 控制端口 ${String(serverPort)}、80、443）。"
else
  check firewall ok "UFW 未启用或无需调整。"
fi

if [ "$owns_account" = true ]; then
  if id dsh-mobile >/dev/null 2>&1; then
    if pgrep -u dsh-mobile >/dev/null 2>&1; then
      fail "dsh-mobile 用户仍有运行中的进程，已保留该用户；请先停止相关进程后重试。"
    fi
    userdel dsh-mobile || fail "删除 dsh-mobile 系统用户失败。"
    check account ok "已删除本次部署创建的 dsh-mobile 系统用户。"
  else
    check account ok "dsh-mobile 系统用户已不存在，无需删除。"
  fi
else
  check account ok "dsh-mobile 系统用户非本次部署创建，已保留。"
fi

echo DSH_MOBILE_UNINSTALL_OK
`;
}
async function runRemoteScript(input, serverAddress, script, environment, knownHostsFile, log) {
	const ssh = process.platform === "win32" ? "ssh.exe" : "ssh";
	const parsedInput = parseVpsDeploymentInput(input);
	const common = sshSessionOptions(knownHostsFile);
	if (parsedInput.sshKeyPath !== void 0) common.push("-i", parsedInput.sshKeyPath);
	const target = `${parsedInput.sshUser}@${serverAddress}`;
	const remoteCommand = parsedInput.sshUser === "root" ? "sh -s" : "sudo -n sh -s";
	const envPrefix = Object.entries(environment).map(([key, value]) => `${key}=${shellQuote(value)}`).join(" ");
	log?.("uninstall-ssh-start", { serverAddress });
	return await runProcess(ssh, [
		...common,
		"-p",
		String(parsedInput.sshPort),
		target,
		`${envPrefix} ${remoteCommand}`.trim()
	], script);
}
/** Remove DSH Mobile-owned server artifacts over a pinned SSH connection. */
async function uninstallVps(serverAddress, uninstall, input, options = {}) {
	const address = validateVpsServerTarget(serverAddress);
	const parsedInput = parseVpsDeploymentInput(input);
	const keyscanOutput = await scanHostKeys({
		sshUser: parsedInput.sshUser,
		sshPort: parsedInput.sshPort,
		sshKeyPath: parsedInput.sshKeyPath
	}, address, options);
	const knownHostsBody = buildPinnedKnownHosts(address, parsedInput.sshPort, keyscanOutput, parsedInput.hostFingerprints);
	options.log?.("host-keys-verified", { serverAddress: address });
	const script = createVpsUninstallScript(uninstall);
	options.log?.("uninstall-start", { serverAddress: address });
	const runRemote = options.runRemoteScript ?? (async (sshInput, host, scriptBody) => {
		const workDirectory = await mkdtemp(join(tmpdir(), "dsh-mobile-known-hosts-"));
		try {
			const knownHostsFile = join(workDirectory, "known_hosts");
			await writeFile(knownHostsFile, knownHostsBody, {
				encoding: "utf8",
				mode: 384
			});
			return await runRemoteScript(sshInput, host, scriptBody, {}, knownHostsFile, options.log);
		} finally {
			await rm(workDirectory, {
				recursive: true,
				force: true
			});
		}
	});
	let result;
	try {
		result = await runRemote(parsedInput, address, script);
	} catch (error) {
		if (error instanceof VpsSshError) {
			const detail = failureDetail(error.stdout, error.stderr, "");
			const code = error.message === "vps_deploy_failed" ? "vps_uninstall_failed" : error.message;
			options.log?.("uninstall-failed", {
				code,
				detail: detail || "no remote output"
			});
			throw new Error(detail === "" ? code : `${code}:${detail}`, { cause: error });
		}
		options.log?.("uninstall-failed", { code: error instanceof Error ? error.message : "unknown" });
		throw error;
	}
	const checks = parseChecks(result.stdout, result.stderr, "");
	for (const check of checks) options.log?.("remote-check", {
		id: check.id,
		status: check.status,
		detail: check.detail
	});
	if (!result.stdout.includes("DSH_MOBILE_UNINSTALL_OK")) {
		if (checks.length === 0) throw new Error("vps_uninstall_failed");
		throw new Error(`vps_uninstall_failed:${checks.map((check) => check.detail).join(" ")}`);
	}
	return Object.freeze({
		version: 1,
		removed: true,
		serverAddress: address,
		checks
	});
}
//#endregion
//#region src/connect-policy.ts
const defaultConnectPolicy = Object.freeze({
	version: 1,
	preferLan: true,
	autoReconnect: true,
	updatedAt: 0
});
function connectPolicyFile(stateDirectory) {
	return join(stateDirectory, "connect-policy.json");
}
async function readConnectPolicy(stateDirectory) {
	try {
		const raw = JSON.parse(await readFile(connectPolicyFile(stateDirectory), "utf8"));
		return {
			version: 1,
			preferLan: typeof raw.preferLan === "boolean" ? raw.preferLan : defaultConnectPolicy.preferLan,
			autoReconnect: typeof raw.autoReconnect === "boolean" ? raw.autoReconnect : defaultConnectPolicy.autoReconnect,
			updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : 0
		};
	} catch {
		return defaultConnectPolicy;
	}
}
async function writeConnectPolicy(stateDirectory, patch) {
	const current = await readConnectPolicy(stateDirectory);
	const next = {
		version: 1,
		preferLan: patch.preferLan ?? current.preferLan,
		autoReconnect: patch.autoReconnect ?? current.autoReconnect,
		updatedAt: Date.now()
	};
	const file = connectPolicyFile(stateDirectory);
	await mkdir(dirname(file), {
		recursive: true,
		mode: 448
	});
	await writeFile(file, JSON.stringify(next), { mode: 384 });
	return next;
}
//#endregion
//#region src/host-metrics.ts
/**
* Real host metrics exposed to paired mobile clients.
*
* The values come from the machine that runs DeepSeek Harness: operating
* system counters for CPU/memory/load, the root filesystem for disk usage,
* and the active default-route interface for network throughput. There is no
* mobile-side sampling and no synthetic fallback: a counter that cannot be
* read is reported as null instead of being guessed.
*/
const run$1 = promisify(execFile);
const COMMAND_TIMEOUT_MS = 4e3;
const COMMAND_MAX_BUFFER = 8388608;
function readCpuTicks() {
	let idle = 0;
	let total = 0;
	for (const cpu of cpus()) {
		const times = cpu.times;
		idle += times.idle;
		total += times.user + times.nice + times.sys + times.idle + times.irq;
	}
	return {
		idle,
		total
	};
}
function cpuUsage(previous, current) {
	if (previous === null) return null;
	const totalDelta = current.total - previous.total;
	const idleDelta = current.idle - previous.idle;
	if (totalDelta <= 0 || idleDelta < 0) return null;
	return Math.max(0, Math.min(100, Number((100 * (1 - idleDelta / totalDelta)).toFixed(1))));
}
/**
* macOS `os.freemem()` only counts completely free pages, so a healthy Mac
* routinely reports ~100% used. `vm_stat` distinguishes inactive/speculative
* pages that the kernel can reclaim immediately. Use that as "available" and
* keep the raw free count for callers that need the exact OS value.
*/
async function darwinAvailableMemory(total) {
	if (platform() !== "darwin") return null;
	const result = await run$1("/usr/bin/vm_stat", [], {
		timeout: COMMAND_TIMEOUT_MS,
		maxBuffer: COMMAND_MAX_BUFFER
	}).catch(() => void 0);
	if (result === void 0) return null;
	const pageSize = Number(result.stdout.match(/page size of (\d+) bytes/u)?.[1] ?? 0);
	if (!Number.isFinite(pageSize) || pageSize <= 0) return null;
	const pages = (label) => {
		const match = result.stdout.match(new RegExp(`Pages ${label}:\\s+(\\d+).`, "u"));
		if (match?.[1] === void 0) return null;
		const value = Number(match[1]);
		return Number.isFinite(value) ? value : null;
	};
	const free = pages("free");
	const inactive = pages("inactive");
	const speculative = pages("speculative");
	if (free === null || inactive === null || speculative === null) return null;
	return Math.max(0, Math.min(total, (free + inactive + speculative) * pageSize));
}
async function linuxAvailableMemory(total) {
	if (platform() !== "linux") return null;
	const match = (await readFile("/proc/meminfo", "utf8").catch(() => "")).match(/^MemAvailable:\s+(\d+) kB$/mu);
	if (match?.[1] === void 0) return null;
	const bytes = Number(match[1]) * 1024;
	if (!Number.isFinite(bytes)) return null;
	return Math.max(0, Math.min(total, bytes));
}
async function availableMemory(total, rawFree) {
	const measured = await darwinAvailableMemory(total) ?? await linuxAvailableMemory(total);
	if (measured === null) return Math.max(0, Math.min(total, rawFree));
	return measured;
}
function interfaceAddress(name) {
	const entries = networkInterfaces()[name];
	if (entries === void 0) return null;
	return entries.find((entry) => entry.family === "IPv4" && entry.internal === false)?.address ?? entries.find((entry) => entry.internal === false)?.address ?? null;
}
function firstUsableInterface() {
	for (const [name, entries] of Object.entries(networkInterfaces())) if (entries?.some((entry) => entry.internal === false && entry.family === "IPv4") === true) return name;
	return null;
}
function number(value) {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
	return value;
}
async function defaultRouteInterface() {
	if (platform() === "darwin") {
		const match = (await run$1("/sbin/route", [
			"-n",
			"get",
			"default"
		], {
			timeout: COMMAND_TIMEOUT_MS,
			maxBuffer: COMMAND_MAX_BUFFER
		}).catch(() => void 0))?.stdout.match(/^\s*interface:\s*(\S+)/mu);
		if (match?.[1] !== void 0) return match[1];
		return null;
	}
	if (platform() === "linux") {
		const route = await readFile("/proc/net/route", "utf8").catch(() => "");
		for (const line of route.split("\n").slice(1)) {
			const fields = line.trim().split(/\s+/u);
			if (fields.length >= 3 && fields[1] === "00000000") return fields[0] ?? null;
		}
		return null;
	}
	if (platform() === "win32") return (await run$1("powershell.exe", [
		"-NoProfile",
		"-NonInteractive",
		"-Command",
		"Get-NetRoute -DestinationPrefix '0.0.0.0/0' | Sort-Object RouteMetric | Select-Object -First 1 -ExpandProperty InterfaceAlias"
	], {
		timeout: COMMAND_TIMEOUT_MS,
		maxBuffer: COMMAND_MAX_BUFFER,
		windowsHide: true
	}).catch(() => void 0))?.stdout.trim() || null;
	return null;
}
function parseDarwinNetstat(output, preferred) {
	let fallback = null;
	for (const line of output.split("\n")) {
		const fields = line.trim().split(/\s+/u);
		if (fields.length < 11) continue;
		const name = fields[0];
		if (name === void 0 || name === "Name") continue;
		const rx = number(Number(fields[6]));
		const tx = number(Number(fields[9]));
		if (rx === null || tx === null) continue;
		const entry = {
			interfaceName: name,
			address: interfaceAddress(name),
			connected: name === preferred,
			rxBytes: rx,
			txBytes: tx
		};
		if (name === preferred) return entry;
		if (fallback === null && name !== "lo0" && name.startsWith("en")) fallback = entry;
	}
	return fallback;
}
async function readDarwinNetwork() {
	const preferred = await defaultRouteInterface();
	if (preferred === null) return null;
	const netstat = await run$1("/usr/sbin/netstat", ["-ibn"], {
		timeout: COMMAND_TIMEOUT_MS,
		maxBuffer: COMMAND_MAX_BUFFER
	}).catch(() => void 0);
	if (netstat === void 0) return null;
	return parseDarwinNetstat(netstat.stdout, preferred);
}
async function readLinuxNetwork() {
	const preferred = await defaultRouteInterface();
	if (preferred === null) return null;
	const content = await readFile("/proc/net/dev", "utf8").catch(() => "");
	for (const line of content.split("\n")) {
		const colon = line.indexOf(":");
		if (colon < 0) continue;
		const name = line.slice(0, colon).trim();
		if (name !== preferred) continue;
		const fields = line.slice(colon + 1).trim().split(/\s+/u);
		const rx = number(Number(fields[0]));
		const tx = number(Number(fields[8]));
		if (rx === null || tx === null) return null;
		return {
			interfaceName: name,
			address: interfaceAddress(name),
			connected: true,
			rxBytes: rx,
			txBytes: tx
		};
	}
	return null;
}
async function readWindowsNetwork() {
	const preferred = await defaultRouteInterface();
	if (preferred === null) return null;
	const result = await run$1("powershell.exe", [
		"-NoProfile",
		"-NonInteractive",
		"-Command",
		`Get-NetAdapterStatistics -Name '${preferred.replaceAll("'", "''")}' | Select-Object ReceivedBytes,SentBytes | ConvertTo-Json -Compress`
	], {
		timeout: COMMAND_TIMEOUT_MS,
		maxBuffer: COMMAND_MAX_BUFFER,
		windowsHide: true
	}).catch(() => void 0);
	if (result === void 0) return null;
	try {
		const parsed = JSON.parse(result.stdout);
		const rx = number(Number(parsed.ReceivedBytes));
		const tx = number(Number(parsed.SentBytes));
		if (rx === null || tx === null) return null;
		return {
			interfaceName: preferred,
			address: interfaceAddress(preferred),
			connected: true,
			rxBytes: rx,
			txBytes: tx
		};
	} catch {
		return null;
	}
}
async function readNetwork() {
	switch (platform()) {
		case "darwin": return readDarwinNetwork();
		case "linux": return readLinuxNetwork();
		case "win32": return readWindowsNetwork();
		default: {
			const name = firstUsableInterface();
			if (name === null) return null;
			return {
				interfaceName: name,
				address: interfaceAddress(name),
				connected: true,
				rxBytes: 0,
				txBytes: 0
			};
		}
	}
}
/** 伪文件系统 / 容器设备：不是用户理解的“磁盘”，参与合计会严重虚高。 */
const PSEUDO_FILESYSTEM = /^(devfs|map|autofs|tmpfs|devtmpfs|udev|proc|sysfs|cgroup|cgroup2|shm|ramfs|squashfs|nsfs|none|overlay|unknown)$/u;
/** 系统内部卷：与根卷共享同一 APFS 容器，重复计入会把容量翻倍；模拟器镜像是 App 的运行时，不算用户的盘。 */
const INTERNAL_MOUNT_PREFIXES = [
	"/System/Volumes/",
	"/private/var/vm",
	"/private/var/run/com.apple.security.cryptexd/",
	"/Library/Developer/CoreSimulator/",
	"/usr/libexec/"
];
/** 与根卷同容量的系统恢复卷：不是独立磁盘，计入会把容量翻倍。 */
const INTERNAL_MOUNTS = /* @__PURE__ */ new Set([
	"/Volumes/Recovery",
	"/Volumes/Preboot",
	"/Volumes/Update",
	"/Volumes/VM",
	"/Volumes/xarts",
	"/Volumes/iSCPreboot",
	"/Volumes/Hardware"
]);
function shouldSkipMount(mount) {
	if (mount.length === 0) return true;
	if (mount.split("/").some((part) => part.startsWith("."))) return true;
	if (INTERNAL_MOUNTS.has(mount)) return true;
	return INTERNAL_MOUNT_PREFIXES.some((prefix) => mount.startsWith(prefix));
}
function diskDisplayName(mount) {
	if (platform() === "win32") return `${mount.slice(0, 2).toUpperCase()} 盘`;
	if (mount === "/") return "系统盘";
	return basename(mount) || mount;
}
/** 真实挂载表：Windows 枚举盘符，macOS / Linux 用 `df` 读本地挂载点。 */
async function localMounts() {
	if (platform() === "win32") {
		const rows = [];
		for (let i = 0; i < 26; i += 1) {
			const mount = `${String.fromCharCode(65 + i)}:\\`;
			try {
				const info = await statfs(mount);
				if (Number(info.blocks) > 0) rows.push({
					device: mount,
					mount
				});
			} catch {}
		}
		return rows;
	}
	const result = await run$1("df", ["-kP", "-l"], {
		timeout: COMMAND_TIMEOUT_MS,
		maxBuffer: COMMAND_MAX_BUFFER
	}).catch(() => void 0);
	if (result === void 0) return [];
	const rows = [];
	for (const line of result.stdout.split("\n").slice(1)) {
		const match = line.match(/^(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)%\s+(.+)$/u);
		if (match === null) continue;
		rows.push({
			device: match[1] ?? "",
			mount: (match[6] ?? "").trim()
		});
	}
	return rows;
}
/**
* 读取这块电脑上的每一块真实磁盘。
* 之前只 statfs('/')，外接硬盘 / 数据盘 / Windows 的 D: 盘全部看不见，
* 手机端就只显示一块盘。现在枚举全部本地挂载点、逐块真实 statfs，
* 并把结果原样交给 App；读不到的盘直接跳过，不猜、不补。
*/
async function readDisks() {
	let mounts = [];
	try {
		mounts = await localMounts();
	} catch {
		mounts = [];
	}
	if (mounts.length === 0) mounts = [{
		device: "root",
		mount: platform() === "win32" ? "C:\\" : "/"
	}];
	mounts.sort((a, b) => a.mount === "/" || a.mount === "C:\\" ? -1 : b.mount === "/" || b.mount === "C:\\" ? 1 : a.mount.localeCompare(b.mount));
	const disks = [];
	const seenDevices = /* @__PURE__ */ new Set();
	const seenCapacity = /* @__PURE__ */ new Set();
	for (const item of mounts) {
		if (shouldSkipMount(item.mount)) continue;
		const bareDevice = item.device.replace(/^\/dev\//u, "");
		if (PSEUDO_FILESYSTEM.test(bareDevice)) continue;
		if (seenDevices.has(item.device)) continue;
		try {
			const info = await statfs(item.mount);
			const blockSize = Number(info.bsize);
			const total = Number(info.blocks) * blockSize;
			const free = Number(info.bavail) * blockSize;
			const used = Math.max(0, Number(info.blocks - info.bfree) * blockSize);
			if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(free)) continue;
			const capacityKey = `${Math.round(total / 1e6)}:${Math.round(free / 1e6)}`;
			if (seenCapacity.has(capacityKey)) continue;
			seenCapacity.add(capacityKey);
			seenDevices.add(item.device);
			disks.push({
				mount: item.mount,
				name: diskDisplayName(item.mount),
				device: item.device,
				totalBytes: total,
				freeBytes: Math.max(0, free),
				usedBytes: used,
				usageRatio: Math.max(0, Math.min(1, used / total))
			});
		} catch {
			continue;
		}
	}
	return disks;
}
function aggregateDisk(disks) {
	if (disks.length === 0) return null;
	let total = 0;
	let free = 0;
	let used = 0;
	for (const disk of disks) {
		total += disk.totalBytes;
		free += disk.freeBytes;
		used += disk.usedBytes;
	}
	if (!Number.isFinite(total) || total <= 0) return null;
	return {
		mount: disks.length === 1 ? disks[0]?.mount ?? "/" : "all",
		totalBytes: total,
		freeBytes: free,
		usedBytes: used,
		usageRatio: Math.max(0, Math.min(1, used / total)),
		count: disks.length
	};
}
var HostMetricsSampler = class {
	previousCpu = null;
	previousNetwork = null;
	previousNetworkAt = 0;
	inflight = null;
	/**
	* Serialize overlapping polls: several paired clients (and multiple cards)
	* may ask at the same second. Sharing one in-flight snapshot keeps CPU/network
	* deltas coherent instead of racing over the previous counters.
	*/
	sample() {
		if (this.inflight !== null) return this.inflight;
		const task = this.sampleOnce();
		this.inflight = task;
		task.finally(() => {
			if (this.inflight === task) this.inflight = null;
		}).catch(() => void 0);
		return task;
	}
	async sampleOnce() {
		const sampledAt = Date.now();
		const currentCpu = readCpuTicks();
		const usagePercent = cpuUsage(this.previousCpu, currentCpu);
		this.previousCpu = currentCpu;
		const [disks, network] = await Promise.all([readDisks(), readNetwork()]);
		const disk = aggregateDisk(disks);
		let rxBytesPerSec = null;
		let txBytesPerSec = null;
		if (network !== null && this.previousNetwork !== null && this.previousNetwork.interfaceName === network.interfaceName) {
			const elapsed = (sampledAt - this.previousNetworkAt) / 1e3;
			if (elapsed > 0) {
				const rxDelta = network.rxBytes - this.previousNetwork.rxBytes;
				const txDelta = network.txBytes - this.previousNetwork.txBytes;
				rxBytesPerSec = Math.max(0, rxDelta) / elapsed;
				txBytesPerSec = Math.max(0, txDelta) / elapsed;
			}
		}
		this.previousNetwork = network;
		this.previousNetworkAt = sampledAt;
		const memoryTotal = totalmem();
		const memoryFree = freemem();
		const memoryAvailable = await availableMemory(memoryTotal, memoryFree);
		const memoryUsed = Math.max(0, memoryTotal - memoryAvailable);
		const memoryRatio = memoryTotal > 0 ? memoryUsed / memoryTotal : 0;
		const loads = loadavg();
		const cpuList = cpus();
		return {
			schemaVersion: 1,
			sampledAt,
			host: {
				name: hostname(),
				platform: platform(),
				release: release(),
				arch: arch(),
				uptimeSec: uptime(),
				cpuModel: cpuList[0]?.model ?? "unknown",
				cpuCount: cpuList.length,
				load1: loads[0] ?? 0,
				load5: loads[1] ?? 0,
				load15: loads[2] ?? 0
			},
			cpu: {
				usagePercent,
				coreCount: cpuList.length
			},
			memory: {
				totalBytes: memoryTotal,
				freeBytes: memoryFree,
				availableBytes: memoryAvailable,
				usedBytes: memoryUsed,
				usageRatio: Math.max(0, Math.min(1, memoryRatio))
			},
			disk,
			disks,
			network: network === null ? null : {
				connected: network.connected,
				interfaceName: network.interfaceName,
				address: network.address,
				rxBytesPerSec,
				txBytesPerSec,
				rxTotalBytes: network.rxBytes,
				txTotalBytes: network.txBytes
			}
		};
	}
};
//#endregion
//#region src/control-bridge.ts
/**
* Mobile control bridge shipped inside dsh-yuyuan-m.
*
* Two capabilities that the plain HTTP RPC surface cannot express:
*  - approval decisions: Host `approval/request` waterfall, parked until the
*    paired phone answers through an authenticated gateway route;
*  - git-like workspace rewind: per-workspace shadow git repository, snapshots
*    requested by the app at turn boundaries, restore with a safety backup.
*/
const run = promisify(execFile);
const APPROVAL_TIMEOUT_MS = 6e5;
const GIT_TIMEOUT_MS = 3e4;
const MAX_BUFFER = 33554432;
const MAX_PATHS = 500;
const CONTROL_BRIDGE_VERSION = "0.9.1";
const CONTROL_BRIDGE_FEATURES = [
	"approvals",
	"rewind",
	"file-read",
	"computer-images",
	"agent-teams",
	"dsh-context",
	"host-metrics",
	"remote-status",
	"approval-tool-calls",
	"workspace-changes",
	"workspace-state",
	"workspace-create",
	"workspace-delete",
	"session-delete",
	"session-delete-full",
	"session-unarchive",
	"session-cleanup",
	"providers-sync",
	"fs-browse",
	"fs-search",
	"fs-mkdir",
	"workspace-create-outside-home",
	"harness-chat",
	"harness-catalog",
	"harness-services",
	"harness-events",
	"harness-configs",
	"harness-providers",
	"harness-inspect",
	"harness-rpc",
	"harness-rpc-invoke",
	"harness-tools",
	"harness-tools-execute",
	"agent-teams-state",
	"agent-teams-plan",
	"agent-teams-halt",
	"harness-rc4-complete",
	"harness-rc4-streams",
	"approval-display",
	"approval-countdown",
	"session-search",
	"workspace-files",
	"terminal-control",
	"connectors",
	"cua-access",
	"jobs-detail",
	"schedule-catalog",
	"deliverables-control",
	"workflow-control",
	"quotes",
	"feedback",
	"action-cards",
	"subagents",
	"agent-presets",
	"auto-review",
	"read-aloud",
	"skills",
	"mcp-manager",
	"settings-write"
];
function json(value, status = 200) {
	return {
		status,
		contentType: "application/json; charset=utf-8",
		body: JSON.stringify(value)
	};
}
function bodyObject(body) {
	if (body.byteLength === 0) throw new Error("missing body");
	const value = JSON.parse(Buffer.from(body).toString("utf8"));
	if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid body");
	return value;
}
function text(value, field, maximum = 4096) {
	if (typeof value !== "string" || value.length === 0 || value.length > maximum) throw new Error(`${field} is invalid`);
	return value;
}
function integer(value, field, minimum = 0) {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) throw new Error(`${field} is invalid`);
	return value;
}
function safeRelative(path) {
	if (path.length === 0 || path.length > 2048 || path.startsWith("/") || path.includes("\0")) throw new Error("path is invalid");
	const parts = path.split("/");
	if (parts.some((part) => part === ".." || part === ".")) throw new Error("path is invalid");
	return parts.join("/");
}
const HARNESS_PROVIDER_NS = "llm-pi-ai";
const HARNESS_PROVIDER_PREFIX = "mt-";
const HARNESS_LOCAL_NO_KEY = "metasteer-local-no-key";
function harnessProviderRoute(providerId) {
	const raw = providerId.trim().toLowerCase();
	if (!/^[a-z0-9][a-z0-9._-]{0,63}$/u.test(raw)) throw new Error("providerId is invalid");
	return `${HARNESS_PROVIDER_PREFIX}${raw}`;
}
function harnessProviderEnv(route) {
	return `MT_${route.slice(3).toUpperCase().replace(/[^A-Z0-9]+/gu, "_")}_API_KEY`;
}
function harnessModelId(value) {
	if (typeof value !== "string" || value.trim().length === 0 || value.length > 200) throw new Error("model.id is invalid");
	return value.trim();
}
function harnessProviderProfile(input, route) {
	const displayName = text(input.displayName, "displayName", 80).trim();
	const baseURL = text(input.baseURL, "baseURL", 2048).trim().replace(/\/+$/u, "");
	if (!/^https?:\/\//iu.test(baseURL)) throw new Error("baseURL must be http(s)");
	const rawModels = input.models;
	if (!Array.isArray(rawModels) || rawModels.length === 0) throw new Error("models is empty");
	const models = rawModels.slice(0, 200).map((model) => {
		if (model === null || typeof model !== "object" || Array.isArray(model)) throw new Error("model is invalid");
		const row = model;
		const id = harnessModelId(row.id);
		return {
			id,
			name: typeof row.name === "string" && row.name.trim().length > 0 ? row.name.trim().slice(0, 200) : id
		};
	});
	const requestedApi = typeof input.api === "string" ? input.api : "";
	const api = requestedApi === "anthropic-messages" || requestedApi === "openai-responses" ? requestedApi : "openai-completions";
	return {
		displayName,
		apiKeyEnv: harnessProviderEnv(route),
		baseURL,
		api,
		models
	};
}
function harnessSettings(ctx) {
	const settings = optionalService(ctx, "settings");
	if (settings === void 0 || typeof settings.describe !== "function" || typeof settings.mutate !== "function") throw new Error("电脑端设置服务不可用");
	const rows = settings.describe({ redactSecrets: true });
	const row = Array.isArray(rows) ? rows.find((item) => item?.ns === HARNESS_PROVIDER_NS) : void 0;
	if (row === void 0) throw new Error("电脑端未启用多提供商能力，请先在 DeepSeek Harness 设置中打开模型设置");
	return {
		settings,
		row
	};
}
async function setHarnessCredential(ctx, ref, secret) {
	const credentials = optionalService(ctx, "credentials");
	if (credentials === void 0 || typeof credentials.set !== "function") throw new Error("电脑端凭据服务不可用");
	await credentials.set(ref, secret);
}
async function unsetHarnessCredential(ctx, ref) {
	const credentials = optionalService(ctx, "credentials");
	if (credentials === void 0 || typeof credentials.unset !== "function") return;
	try {
		await credentials.unset(ref);
	} catch {}
}
async function upsertHarnessProvider(ctx, input) {
	const route = harnessProviderRoute(text(input.providerId, "providerId", 64));
	const profile = harnessProviderProfile(input, route);
	const key = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
	if (key.length > 0) await setHarnessCredential(ctx, String(profile.apiKeyEnv), key);
	else if (input.hasKey === false) await setHarnessCredential(ctx, String(profile.apiKeyEnv), HARNESS_LOCAL_NO_KEY);
	const { settings, row } = harnessSettings(ctx);
	await settings.mutate(HARNESS_PROVIDER_NS, [{
		op: "set",
		path: ["providers", route],
		value: profile
	}], row.revision);
	return {
		route,
		profile
	};
}
async function removeHarnessProvider(ctx, providerId) {
	const route = harnessProviderRoute(providerId);
	const { settings, row } = harnessSettings(ctx);
	const profile = row.user?.providers?.[route];
	await settings.mutate(HARNESS_PROVIDER_NS, [{
		op: "unset",
		path: ["providers", route]
	}], row.revision);
	if (typeof profile?.apiKeyEnv === "string" && profile.apiKeyEnv.startsWith("MT_")) await unsetHarnessCredential(ctx, profile.apiKeyEnv);
	return { route };
}
async function syncAllHarnessProviders(ctx, inputs) {
	if (!Array.isArray(inputs)) throw new Error("providers is invalid");
	const { settings, row } = harnessSettings(ctx);
	const merged = { ...row.user?.providers ?? {} };
	const routes = [];
	for (const input of inputs.slice(0, 80)) {
		if (input === null || typeof input !== "object" || Array.isArray(input)) continue;
		const item = input;
		const route = harnessProviderRoute(text(item.providerId, "providerId", 64));
		const profile = harnessProviderProfile(item, route);
		const key = typeof item.apiKey === "string" ? item.apiKey.trim() : "";
		if (key.length > 0) await setHarnessCredential(ctx, String(profile.apiKeyEnv), key);
		else if (item.hasKey === false) await setHarnessCredential(ctx, String(profile.apiKeyEnv), HARNESS_LOCAL_NO_KEY);
		merged[route] = profile;
		routes.push(route);
	}
	if (routes.length === 0) return {
		ok: true,
		synced: 0,
		routes: []
	};
	await settings.mutate(HARNESS_PROVIDER_NS, [{
		op: "set",
		path: ["providers"],
		value: merged
	}], row.revision);
	return {
		ok: true,
		synced: routes.length,
		routes
	};
}
function listHarnessProviders(ctx) {
	const { row } = harnessSettings(ctx);
	const raw = row.user?.providers ?? {};
	const providers = Object.entries(raw).map(([route, value]) => ({
		route,
		providerId: route.startsWith(HARNESS_PROVIDER_PREFIX) ? route.slice(3) : route,
		displayName: typeof value?.displayName === "string" ? value.displayName : route,
		baseURL: typeof value?.baseURL === "string" ? value.baseURL : "",
		api: typeof value?.api === "string" ? value.api : "",
		models: Array.isArray(value?.models) ? value.models.map((model) => model?.id).filter((id) => typeof id === "string") : []
	}));
	let loaded = [];
	try {
		const llm = optionalService(ctx, "llm");
		if (llm !== void 0 && typeof llm.listProviders === "function") loaded = llm.listProviders();
	} catch {}
	return {
		ok: true,
		namespace: HARNESS_PROVIDER_NS,
		providers,
		loaded: loaded.map((provider) => ({
			id: typeof provider?.id === "string" ? provider.id : "",
			name: typeof provider?.name === "string" ? provider.name : "",
			models: Array.isArray(provider?.models) ? provider.models.length : 0
		})).filter((provider) => provider.id.length > 0)
	};
}
/**
* Pure model chat for a paired device model.
*
* This route intentionally passes no `tools` array: selecting a device model in
* the mobile "chat" mode must behave like a normal model conversation, not a
* Harness agent run. The Host's own LLM service still performs the real provider
* call, so keys, routes and usage accounting stay on the computer.
*/
async function chatWithHarnessModel(ctx, body) {
	const llm = optionalService(ctx, "llm");
	if (llm === void 0 || typeof llm.stream !== "function") throw new Error("电脑端模型服务不可用");
	const provider = text(body.provider, "provider", 200);
	const model = text(body.model, "model", 200);
	const rawMessages = body.messages;
	if (!Array.isArray(rawMessages) || rawMessages.length === 0 || rawMessages.length > 60) throw new Error("messages is invalid");
	const messages = [];
	for (const [index, item] of rawMessages.entries()) {
		if (item === null || typeof item !== "object" || Array.isArray(item)) throw new Error("message is invalid");
		const row = item;
		const role = row.role === "assistant" ? "assistant" : "user";
		const trimmed = (typeof row.content === "string" ? row.content : "").trim();
		if (trimmed.length === 0) continue;
		if (trimmed.length > 2e4) throw new Error("message is too long");
		if (role === "assistant") {
			const sourceProvider = typeof row.provider === "string" && row.provider.length > 0 ? row.provider : provider;
			const sourceModel = typeof row.model === "string" && row.model.length > 0 ? row.model : model;
			messages.push({
				role: "assistant",
				id: `dsh-mobile-chat-${index}`,
				content: [{
					type: "text",
					text: trimmed
				}],
				source: {
					kind: "model",
					provider: sourceProvider,
					model: sourceModel
				}
			});
		} else messages.push({
			role: "user",
			content: [{
				type: "text",
				text: trimmed
			}]
		});
	}
	if (messages.length === 0) throw new Error("messages is empty");
	const rawSystem = typeof body.system === "string" ? body.system.trim() : "";
	const system = rawSystem.length > 0 ? rawSystem.slice(0, 8192) : void 0;
	let output = "";
	let usage;
	let finishKind = "stop";
	for await (const chunk of llm.stream({
		provider,
		model,
		messages,
		system,
		maxTokens: 4096
	})) {
		if (chunk === null || typeof chunk !== "object") continue;
		if (chunk.type === "text-delta" && typeof chunk.text === "string") output += chunk.text;
		else if (chunk.type === "usage" && chunk.usage !== void 0) usage = chunk.usage;
		else if (chunk.type === "finish") {
			finishKind = typeof chunk.reason?.kind === "string" ? chunk.reason.kind : "stop";
			if (chunk.reason?.kind === "error" || chunk.reason?.kind === "aborted") {
				const failure = chunk.reason?.failure;
				throw new Error(typeof failure?.message === "string" ? failure.message : String(failure?.code ?? "模型生成失败"));
			}
		}
	}
	const trimmed = output.trim();
	if (trimmed.length === 0) throw new Error("模型没有返回内容");
	return {
		ok: true,
		text: trimmed,
		provider,
		model,
		finish: finishKind,
		usage
	};
}
async function workspaceRoot(path) {
	return await realpath(path);
}
async function isDirectoryPath(target) {
	try {
		return (await stat(target)).isDirectory();
	} catch {
		return false;
	}
}
function parentPath(target) {
	const parent = resolve(target, "..");
	return parent === target ? void 0 : parent;
}
function directoryEntry(target, name) {
	return {
		name,
		path: join(target, name),
		kind: "directory"
	};
}
/** 跨平台根目录：macOS 根/家目录/外接卷，Windows 盘符，Linux 根/挂载点。 */
async function hostRoots() {
	const roots = [];
	const push = (name, path, kind) => {
		if (!roots.some((item) => item.path === path)) roots.push({
			name,
			path,
			kind
		});
	};
	const os = platform();
	if (os === "win32") {
		const systemDrive = process.env.SystemDrive ?? "C:";
		for (let i = 0; i < 26; i += 1) {
			const letter = String.fromCharCode(65 + i);
			const drive = `${letter}:\\`;
			if (drive.toLowerCase().startsWith(systemDrive.toLowerCase()) || await isDirectoryPath(drive)) push(`${letter}: 盘`, drive, "drive");
		}
	} else {
		push("根目录", "/", "root");
		push("用户目录", homedir(), "home");
		if (os === "darwin") {
			push("外接卷", "/Volumes", "volumes");
			try {
				const volumes = await readdir("/Volumes", { withFileTypes: true });
				for (const entry of volumes) if (entry.isDirectory() || entry.isSymbolicLink()) push(entry.name, join("/Volumes", entry.name), "volume");
			} catch {}
		} else {
			push("挂载点", "/mnt", "mounts");
			push("媒体", "/media", "media");
			push("用户列表", "/home", "home");
			for (const base of ["/media", "/run/media"]) {
				let users = [];
				try {
					users = await readdir(base, { withFileTypes: true });
				} catch {
					continue;
				}
				for (const user of users) {
					if (!user.isDirectory()) continue;
					const userDir = join(base, user.name);
					try {
						const volumes = await readdir(userDir, { withFileTypes: true });
						for (const volume of volumes) if (volume.isDirectory() || volume.isSymbolicLink()) push(volume.name, join(userDir, volume.name), "volume");
					} catch {}
				}
			}
		}
	}
	return roots;
}
async function listDirectory(input, query, limit) {
	const target = input === void 0 ? homedir() : resolve(input);
	if (!isAbsolute(target)) throw new Error("path must be absolute");
	let dirs;
	try {
		dirs = await readdir(target, { withFileTypes: true });
	} catch (error) {
		const code = error.code;
		const reason = code === "EACCES" || code === "EPERM" ? `permission-denied:${target}` : code === "ENOENT" ? `not-found:${target}` : `unreadable:${target}`;
		return {
			path: target,
			parent: parentPath(target),
			entries: [],
			files: [],
			fileCount: 0,
			error: reason
		};
	}
	const entries = dirs.filter((entry) => entry.isDirectory() || entry.isSymbolicLink()).map((entry) => entry.name).filter((name) => query.length === 0 || name.toLowerCase().includes(query.toLowerCase())).sort((a, b) => a.localeCompare(b, void 0, {
		numeric: true,
		sensitivity: "base"
	})).slice(0, limit);
	const files = dirs.filter((entry) => entry.isFile()).map((entry) => entry.name).filter((name) => query.length === 0 || name.toLowerCase().includes(query.toLowerCase())).sort((a, b) => a.localeCompare(b, void 0, {
		numeric: true,
		sensitivity: "base"
	})).slice(0, Math.min(limit, 200));
	return {
		path: target,
		parent: parentPath(target),
		entries: entries.map((name) => directoryEntry(target, name)),
		files: files.map((name) => ({
			name,
			path: join(target, name)
		})),
		fileCount: files.length,
		error: void 0
	};
}
async function nativeFolderSearch(root, query, limit) {
	const needle = query.trim().toLowerCase();
	let lines = [];
	if (platform() === "darwin") {
		const escaped = query.trim().replace(/\\/g, "\\\\").replace(/"/g, "\\\"");
		const { stdout } = await run("mdfind", [
			"-onlyin",
			root,
			`kMDItemFSName == "*${escaped}*"c`
		], {
			timeout: 8e3,
			maxBuffer: 4194304
		});
		lines = stdout.split("\n");
	} else if (platform() === "linux") {
		const escaped = query.trim().replace(/[*?[\]\\]/g, (char) => `\\${char}`);
		const { stdout } = await run("find", [
			root,
			"-maxdepth",
			"6",
			"-type",
			"d",
			"-iname",
			`*${escaped}*`
		], {
			timeout: 12e3,
			maxBuffer: 4194304
		});
		lines = stdout.split("\n");
	} else return [];
	const results = [];
	for (const raw of lines) {
		const candidate = raw.trim();
		if (candidate.length === 0 || candidate === root || !inside(root, candidate)) continue;
		if (candidate.split(/[\\/]/).some((segment) => segment === "node_modules" || segment === ".git" || segment === "$RECYCLE.BIN")) continue;
		try {
			if (!(await stat(candidate)).isDirectory()) continue;
		} catch {
			continue;
		}
		if (!basename(candidate).toLowerCase().includes(needle)) continue;
		results.push(directoryEntry(parentPath(candidate) ?? root, basename(candidate)));
		if (results.length >= limit) break;
	}
	return results;
}
async function searchDirectories(rootInput, query, limit) {
	if (query.trim().length === 0) throw new Error("query is required");
	const root = resolve(rootInput === void 0 ? homedir() : rootInput);
	if (!isAbsolute(root)) throw new Error("path must be absolute");
	const needle = query.trim().toLowerCase();
	const results = [];
	try {
		const nativeResults = await nativeFolderSearch(root, query, limit);
		if (nativeResults.length > 0) return {
			root,
			query,
			entries: nativeResults
		};
		if (platform() === "darwin" || platform() === "linux") return {
			root,
			query,
			entries: []
		};
	} catch {}
	let scanned = 0;
	const queue = [{
		path: root,
		depth: 0
	}];
	while (queue.length > 0 && results.length < limit && scanned < 6e3) {
		const current = queue.shift();
		let entries;
		try {
			entries = await readdir(current.path, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
			scanned += 1;
			if (entry.name === ".git" || entry.name === "node_modules" || entry.name === "Library" || entry.name === "$RECYCLE.BIN") continue;
			const child = join(current.path, entry.name);
			if (entry.name.toLowerCase().includes(needle)) results.push(directoryEntry(current.path, entry.name));
			if (results.length >= limit) break;
			if (current.depth < 5) queue.push({
				path: child,
				depth: current.depth + 1
			});
		}
	}
	return {
		root,
		query,
		entries: results
	};
}
function inside(root, candidate) {
	if (candidate === root) return true;
	if (root === sep) return candidate.startsWith(sep);
	return candidate.startsWith(`${root}${sep}`);
}
/** Per-workspace shadow git repository with an app-requested snapshot timeline. */
var RewindStore = class {
	root;
	queues = /* @__PURE__ */ new Map();
	constructor(root) {
		this.root = root;
	}
	async gitDirectory(workspace) {
		const root = await workspaceRoot(workspace);
		const hash = createHash("sha256").update(root).digest("hex").slice(0, 24);
		const directory = join(this.root, hash);
		await mkdir(directory, {
			recursive: true,
			mode: 448
		});
		try {
			await readFile(join(directory, "HEAD"));
		} catch {
			await run("git", [
				"init",
				"--bare",
				directory
			], {
				timeout: GIT_TIMEOUT_MS,
				maxBuffer: MAX_BUFFER
			});
			await mkdir(join(directory, "info"), {
				recursive: true,
				mode: 448
			});
			await writeFile(join(directory, "info", "exclude"), [
				".git",
				"node_modules",
				"DerivedData",
				".build",
				".dsh",
				".DS_Store",
				"*.log",
				"*.tmp",
				"*.zstd",
				"dist",
				"build",
				"Pods",
				".next"
			].join("\n") + "\n", { mode: 384 });
		}
		return {
			workspace: root,
			directory
		};
	}
	async git(repo, args) {
		const { stdout } = await run("git", [
			"--git-dir",
			repo.directory,
			"--work-tree",
			repo.workspace,
			"-c",
			"user.name=Metasteer Rewind",
			"-c",
			"user.email=rewind@metasteer.local",
			"-c",
			"core.autocrlf=false",
			...args
		], {
			timeout: GIT_TIMEOUT_MS,
			maxBuffer: MAX_BUFFER,
			env: {
				...process.env,
				GIT_TERMINAL_PROMPT: "0",
				GIT_OPTIONAL_LOCKS: "0"
			}
		});
		return stdout;
	}
	serialized(workspace, action) {
		const current = (this.queues.get(workspace) ?? Promise.resolve()).then(action, action);
		this.queues.set(workspace, current.catch(() => void 0));
		return current;
	}
	async snapshot(workspace, sessionId, turn, seq) {
		return this.serialized(workspace, async () => {
			const repo = await this.gitDirectory(workspace);
			await this.git(repo, [
				"add",
				"-A",
				"--ignore-errors"
			]).catch(() => void 0);
			const message = `metasteer session=${sessionId} turn=${turn} seq=${seq} at=${(/* @__PURE__ */ new Date()).toISOString()}`;
			await this.git(repo, [
				"commit",
				"--allow-empty",
				"-m",
				message
			]);
			return {
				commit: (await this.git(repo, ["rev-parse", "HEAD"])).trim(),
				createdAt: Date.now(),
				message,
				turn,
				seq
			};
		});
	}
	async timeline(workspace, sessionId) {
		const repo = await this.gitDirectory(workspace);
		await readFile(join(repo.directory, "HEAD")).catch(() => {
			throw new Error("no snapshots");
		});
		const output = await this.git(repo, [
			"log",
			"--format=%H%x1f%ct%x1f%s",
			"--max-count=300"
		]);
		const snapshots = [];
		for (const line of output.split("\n")) {
			if (line.length === 0) continue;
			const [commit, seconds, message] = line.split("");
			if (commit === void 0 || seconds === void 0 || message === void 0) continue;
			if (!message.startsWith(`metasteer session=${sessionId} `)) continue;
			const turn = Number(/turn=(\d+)/.exec(message)?.[1] ?? "0");
			const seq = Number(/seq=(\d+)/.exec(message)?.[1] ?? "0");
			snapshots.push({
				commit,
				createdAt: Number(seconds) * 1e3,
				message,
				turn,
				seq
			});
		}
		return snapshots;
	}
	async diff(workspace, commit, path) {
		if (!/^[a-f0-9]{40}$/u.test(commit)) throw new Error("commit is invalid");
		const repo = await this.gitDirectory(workspace);
		const relative = safeRelative(path);
		return await this.git(repo, ["rev-parse", `${commit}^`]).then(() => true).catch(() => false) ? this.git(repo, [
			"diff",
			"--no-color",
			"--unified=3",
			`${commit}^`,
			commit,
			"--",
			relative
		]) : this.git(repo, [
			"show",
			"--no-color",
			"--format=",
			"--unified=3",
			commit,
			"--",
			relative
		]);
	}
	async restore(workspace, sessionId, commit, paths) {
		if (!/^[a-f0-9]{40}$/u.test(commit)) throw new Error("commit is invalid");
		return this.serialized(workspace, async () => {
			const repo = await this.gitDirectory(workspace);
			await this.git(repo, [
				"add",
				"-A",
				"--ignore-errors"
			]).catch(() => void 0);
			await this.git(repo, [
				"commit",
				"--allow-empty",
				"-m",
				`metasteer-backup session=${sessionId} at=${(/* @__PURE__ */ new Date()).toISOString()}`
			]);
			const backup = (await this.git(repo, ["rev-parse", "HEAD"])).trim();
			const list = paths === void 0 ? void 0 : [...new Set(paths)].slice(0, MAX_PATHS);
			if (paths !== void 0 && (list === void 0 || list.length !== paths.length)) throw new Error("too many paths");
			const restored = [];
			const skipped = [];
			for (const raw of list ?? []) {
				const relative = safeRelative(raw);
				const target = resolve(repo.workspace, relative);
				if (!inside(repo.workspace, target)) {
					skipped.push(relative);
					continue;
				}
				try {
					await this.git(repo, [
						"checkout",
						commit,
						"--",
						relative
					]);
					restored.push(relative);
				} catch {
					skipped.push(relative);
				}
			}
			if (list === void 0) await this.git(repo, [
				"checkout",
				commit,
				"--",
				"."
			]).then(() => void 0).catch(() => void 0);
			return {
				backup,
				restored,
				skipped
			};
		});
	}
};
function optionalService(ctx, key) {
	try {
		const viaGet = typeof ctx?.get === "function" ? ctx.get(key) : void 0;
		if (viaGet !== void 0) return viaGet;
		return ctx?.[key];
	} catch {
		try {
			return ctx?.[key];
		} catch {
			return;
		}
	}
}
function errorText(error) {
	return error instanceof Error ? error.message : String(error);
}
function harnessErrorDetail(error) {
	if (error === null || typeof error !== "object") return null;
	const item = error;
	const detail = {};
	if (typeof item.name === "string") detail.name = item.name;
	if (typeof item.code === "string") detail.code = item.code;
	if (typeof item.message === "string") detail.message = item.message;
	if (item.details !== void 0) try {
		detail.details = JSON.parse(JSON.stringify(item.details));
	} catch {}
	return Object.keys(detail).length === 0 ? null : detail;
}
function harnessLiveServiceKeys(ctx) {
	try {
		const props = optionalService(ctx, "reflect")?.props;
		if (props !== null && typeof props === "object") return Object.keys(props).sort();
	} catch {}
	return [];
}
function harnessAgent(ctx, sessionId) {
	try {
		const registry = optionalService(ctx, "agents");
		if (registry !== void 0 && typeof registry.get === "function") return registry.get(sessionId);
	} catch {}
}
function harnessInspect(ctx, provider, method, input, signal, platform = "host", agent) {
	const inspect = optionalService(ctx, "cordisInspect");
	if (inspect === void 0 || typeof inspect.query !== "function") return Promise.reject(/* @__PURE__ */ new Error("cordisInspect service is unavailable"));
	return inspect.query(platform, provider, method, input, agent, signal);
}
function harnessJsonSafe(value, depth = 0) {
	if (depth > 8) return void 0;
	const kind = typeof value;
	if (value === null || kind === "string" || kind === "boolean") return value;
	if (kind === "number") return Number.isFinite(value) ? value : null;
	if (kind === "bigint") return value.toString();
	if (kind === "undefined" || kind === "function" || kind === "symbol") return void 0;
	if (Array.isArray(value)) {
		const out = [];
		for (let index = 0; index < value.length; index += 1) {
			const next = harnessJsonSafe(value[index], depth + 1);
			if (next !== void 0) out.push(next);
		}
		return out;
	}
	if (kind === "object") {
		const out = {};
		for (const key in value) {
			if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
			const next = harnessJsonSafe(value[key], depth + 1);
			if (next !== void 0) out[key] = next;
		}
		return out;
	}
	return String(value);
}
function harnessToolDefinitions(ctx, agent) {
	try {
		const tools = optionalService(ctx, "tools");
		if (tools === void 0 || typeof tools.getAll !== "function") return [];
		const all = tools.getAll(agent) ?? [];
		return Array.from(all, (tool) => ({
			name: tool.name,
			description: tool.description ?? "",
			parameters: harnessJsonSafe(tool.parameters ?? {}),
			output: tool.output === void 0 ? null : harnessJsonSafe(tool.output),
			timeoutMs: tool.timeoutMs ?? null,
			host: tool.host ?? null,
			deferLoading: tool.deferLoading === true,
			hasGuidance: tool.guidance !== void 0,
			presentCall: typeof tool.presentCall === "function",
			presentResult: typeof tool.presentResult === "function"
		}));
	} catch {
		return [];
	}
}
function harnessRpcDescriptors(ctx) {
	try {
		const local = optionalService(ctx, "typert")?.local;
		if (local === void 0 || typeof local.list !== "function") return [];
		const list = local.list() ?? [];
		return Array.from(list, (d) => ({
			endpoint: `${d.namespace}/${d.method}`,
			id: d.id,
			service: d.service,
			namespace: d.namespace,
			method: d.method,
			mode: d.mode === "stream" ? "stream" : "unary",
			invocation: d.invocation?.kind ?? "direct",
			parameters: Array.isArray(d.parameters) ? d.parameters.map((p) => ({
				name: p.name,
				wire: p.wire ?? p.name,
				source: p.source ?? "json",
				required: p.acceptsUndefined !== true,
				description: p.description ?? null,
				lookup: p.lookup ?? null
			})) : [],
			description: d.description ?? null,
			hasUplink: d.uplink !== void 0,
			supportsCancellation: d.cancellation !== void 0
		}));
	} catch {
		return [];
	}
}
/** Host 只提供 archiveSession，没有反向 RPC；这里复用官方 workspaceRegistry 的持久化归档集合。 */
async function unarchiveSession(ctx, sessionId) {
	const ui = optionalService(ctx, "uiWorkspace");
	if (ui !== void 0 && typeof ui.unarchiveSession === "function") {
		await ui.unarchiveSession(sessionId);
		return "ui";
	}
	const registry = optionalService(ctx, "workspaceRegistry");
	if (registry !== void 0 && typeof registry.unarchiveSession === "function") {
		await registry.unarchiveSession(sessionId);
		return "registry";
	}
	if (registry === void 0 || typeof registry.enqueueOperation !== "function" || typeof registry.requireState !== "function" || typeof registry.setState !== "function") throw new Error("workspaceRegistry service is unavailable");
	await registry.enqueueOperation(async () => {
		const state = registry.requireState();
		const archived = state?.archivedSessionIds;
		if (!Array.isArray(archived) || !archived.includes(sessionId)) return;
		await registry.setState({
			...state,
			archivedSessionIds: archived.filter((id) => id !== sessionId)
		});
	});
	return "registry";
}
function installControlBridge(ctx, stateDirectory, mobileAccess, remoteStatus) {
	const rewind = new RewindStore(join(stateDirectory, "control-rewind"));
	const pending = /* @__PURE__ */ new Map();
	const hostMetrics = new HostMetricsSampler();
	const listener = (request) => {
		const id = randomUUID();
		const sessionId = typeof request?.agent?.session?.id === "string" ? request.agent.session.id : "";
		return new Promise((resolveOutcome) => {
			let settled = false;
			let timer;
			const settle = (outcome) => {
				if (settled) return;
				settled = true;
				if (timer !== void 0) clearTimeout(timer);
				pending.delete(id);
				resolveOutcome(outcome);
			};
			const createdAt = Date.now();
			pending.set(id, {
				id,
				sessionId,
				toolName: typeof request?.toolName === "string" ? request.toolName : "tool",
				reason: typeof request?.reason === "string" ? request.reason : "",
				displayReason: approvalDisplayReason(request),
				approveLabel: typeof request?.approveLabel === "string" ? request.approveLabel : void 0,
				rejectLabel: typeof request?.rejectLabel === "string" ? request.rejectLabel : void 0,
				rememberLabel: typeof request?.rememberLabel === "string" ? request.rememberLabel : void 0,
				createdAt,
				expiresAt: createdAt + APPROVAL_TIMEOUT_MS,
				toolCallId: approvalToolCallId(request),
				settle
			});
			timer = setTimeout(() => settle("unavailable"), APPROVAL_TIMEOUT_MS);
			const signal = request?.signal;
			if (signal !== void 0) {
				if (signal.aborted) settle("cancelled");
				else signal.addEventListener("abort", () => settle("cancelled"), { once: true });
			}
		});
	};
	/**
	* Host 的 session/list 只能归档，没有物理删除。真正的删除必须同时处理：
	* 1) 运行中的 Agent 拒绝删除；空闲 Agent 先按 fiber 顺序卸载，关闭持久化 writer；
	* 2) 从 `ctx.sessions.store` detach，避免磁盘删除后仍以 ghost 行出现；
	* 3) 从每个 workspace 的 sessionIds detach；
	* 4) 从 workspaceRegistry 的 archived/pinned 集合移除；
	* 5) 删除 `$DSH_HOME/sessions/<workspace>/<sessionId>` 与投影缓存。
	* 只允许精确的 `session-<uuid>`，拒绝路径穿越。
	*/
	async function deleteSessionFiles(sessionId) {
		if (!/^session-[A-Za-z0-9-]{1,96}$/u.test(sessionId)) throw new Error("sessionId is invalid");
		const dirs = await findSessionDirectories(sessionId);
		for (const directory of dirs) await rm(directory, {
			recursive: true,
			force: true
		});
		return dirs;
	}
	async function findSessionDirectories(sessionId) {
		if (!/^session-[A-Za-z0-9-]{1,96}$/u.test(sessionId)) throw new Error("sessionId is invalid");
		const roots = [join(homedir(), ".dsh", "sessions")];
		const dshHome = process.env.DSH_HOME?.trim();
		if (dshHome !== void 0 && dshHome.length > 0) roots.push(join(dshHome, "sessions"));
		const matches = [];
		for (const root of [...new Set(roots)]) {
			let groups;
			try {
				groups = await readdir(root);
			} catch {
				continue;
			}
			for (const group of groups) {
				if (group.startsWith(".")) continue;
				const candidate = join(root, group, sessionId);
				try {
					if ((await stat(candidate)).isDirectory()) matches.push(candidate);
				} catch {}
			}
		}
		return matches;
	}
	async function detachWorkspaceRecords(ctx, sessionId) {
		const registry = optionalService(ctx, "workspaceRegistry");
		if (registry === void 0 || typeof registry.list !== "function") return 0;
		let removed = 0;
		for (const workspace of registry.list()) try {
			const ids = workspace?.sessionIds;
			if (Array.isArray(ids) && ids.includes(sessionId) && typeof workspace.detachSession === "function") {
				await workspace.detachSession(sessionId);
				removed += 1;
			}
		} catch {}
		return removed;
	}
	async function removeRegistryReferences(ctx, sessionId) {
		const registry = optionalService(ctx, "workspaceRegistry");
		if (registry === void 0 || typeof registry.enqueueOperation !== "function" || typeof registry.requireState !== "function" || typeof registry.setState !== "function") return {
			archived: false,
			pinned: false
		};
		let archived = false;
		let pinned = false;
		await registry.enqueueOperation(async () => {
			const state = registry.requireState();
			const archivedIds = state?.archivedSessionIds;
			const pinnedIds = state?.pinnedSessionIds;
			const nextArchived = Array.isArray(archivedIds) ? archivedIds.filter((id) => id !== sessionId) : [];
			const nextPinned = Array.isArray(pinnedIds) ? pinnedIds.filter((id) => id !== sessionId) : [];
			archived = Array.isArray(archivedIds) && archivedIds.length !== nextArchived.length;
			pinned = Array.isArray(pinnedIds) && pinnedIds.length !== nextPinned.length;
			if (archived || pinned) await registry.setState({
				...state,
				archivedSessionIds: nextArchived,
				pinnedSessionIds: nextPinned
			});
		});
		return {
			archived,
			pinned
		};
	}
	async function disposeIdleSessionAgent(ctx, sessionId) {
		const agent = optionalService(ctx, "agents")?.get?.(sessionId);
		if (agent === void 0) return false;
		if (agent.status === "running") throw new Error("session is running; stop it before deleting");
		const fiber = agent?.ctx?.fiber;
		if (fiber?._unload === void 0) throw new Error("session agent could not be stopped");
		try {
			await fiber._unload();
			return true;
		} catch (error) {
			throw new Error(`session agent could not be stopped: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	function detachLiveSession(ctx, sessionId) {
		const entry = optionalService(ctx, "sessions")?.store?.get?.(sessionId);
		if (entry?.detach === void 0) return false;
		try {
			entry.detach();
			return true;
		} catch {
			return false;
		}
	}
	async function removeProjectionCache(sessionId) {
		if (!/^session-[A-Za-z0-9-]{1,96}$/u.test(sessionId)) return 0;
		const roots = [join(homedir(), ".dsh")];
		const dshHome = process.env.DSH_HOME?.trim();
		if (dshHome !== void 0 && dshHome.length > 0) roots.push(dshHome);
		let removed = 0;
		for (const root of [...new Set(roots)]) {
			const sessionsDir = join(root, "storages", "session_projcache", "sessions");
			let entries;
			try {
				entries = await readdir(sessionsDir);
			} catch {
				continue;
			}
			for (const entry of entries) {
				if (entry !== `${sessionId}.json` && entry !== `${sessionId}.json.tmp`) continue;
				try {
					await rm(join(sessionsDir, entry), { force: true });
					removed += 1;
				} catch {}
			}
		}
		return removed;
	}
	/**
	* Host 在 dispose 后仍可能把内存里的 projection 再写回 cache，单次 rm 会留下
	* 一个“删除成功、磁盘还在”的假象。这里按真实写回窗口做多次清理并复核，
	* 只有确认所有 cache 文件不存在才返回。
	*/
	async function removeProjectionCacheStable(sessionId) {
		let removed = 0;
		for (const delayMs of [
			0,
			250,
			800
		]) {
			if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
			removed += await removeProjectionCache(sessionId);
		}
		const leftovers = await projectionCacheFiles(sessionId);
		if (leftovers.length > 0) throw new Error(`session projection cache still exists: ${leftovers.join(", ")}`);
		return removed;
	}
	async function projectionCacheFiles(sessionId) {
		if (!/^session-[A-Za-z0-9-]{1,96}$/u.test(sessionId)) return [];
		const roots = [join(homedir(), ".dsh")];
		const dshHome = process.env.DSH_HOME?.trim();
		if (dshHome !== void 0 && dshHome.length > 0) roots.push(dshHome);
		const matches = [];
		for (const root of [...new Set(roots)]) {
			const sessionsDir = join(root, "storages", "session_projcache", "sessions");
			for (const name of [`${sessionId}.json`, `${sessionId}.json.tmp`]) try {
				await stat(join(sessionsDir, name));
				matches.push(join(sessionsDir, name));
			} catch {}
		}
		return matches;
	}
	async function sessionStillExists(ctx, sessionId) {
		const live = optionalService(ctx, "sessions")?.get?.(sessionId);
		if (live !== void 0 && live?.status === "running") return true;
		const persistence = optionalService(ctx, "sessionPersistence");
		if (persistence !== void 0 && typeof persistence.stat === "function") try {
			if (await persistence.stat(sessionId) !== void 0) return true;
		} catch {
			return true;
		}
		return (await findSessionDirectories(sessionId)).length > 0;
	}
	/** 清理 registry 中已无对应会话/目录的历史归档与置顶幽灵项，并删除其投影缓存。 */
	async function cleanupStaleSessionReferences(ctx) {
		const registry = optionalService(ctx, "workspaceRegistry");
		if (registry === void 0 || typeof registry.enqueueOperation !== "function" || typeof registry.requireState !== "function" || typeof registry.setState !== "function") throw new Error("workspaceRegistry service is unavailable");
		const state = registry.requireState();
		const archivedIds = Array.isArray(state?.archivedSessionIds) ? state.archivedSessionIds : [];
		const pinnedIds = Array.isArray(state?.pinnedSessionIds) ? state.pinnedSessionIds : [];
		const staleArchived = [];
		const stalePinned = [];
		for (const id of archivedIds) if (!await sessionStillExists(ctx, id)) staleArchived.push(id);
		for (const id of pinnedIds) if (!await sessionStillExists(ctx, id)) stalePinned.push(id);
		if (staleArchived.length === 0 && stalePinned.length === 0) return {
			archived: [],
			pinned: [],
			cache: 0
		};
		let cache = 0;
		for (const id of [.../* @__PURE__ */ new Set([...staleArchived, ...stalePinned])]) cache += await removeProjectionCache(id);
		await registry.enqueueOperation(async () => {
			const latest = registry.requireState();
			await registry.setState({
				...latest,
				archivedSessionIds: (Array.isArray(latest?.archivedSessionIds) ? latest.archivedSessionIds : []).filter((id) => !staleArchived.includes(id)),
				pinnedSessionIds: (Array.isArray(latest?.pinnedSessionIds) ? latest.pinnedSessionIds : []).filter((id) => !stalePinned.includes(id))
			});
		});
		return {
			archived: staleArchived,
			pinned: stalePinned,
			cache
		};
	}
	const off = typeof ctx?.on === "function" ? ctx.on("approval/request", listener) : void 0;
	const definition = {
		schemaVersion: 1,
		id: "metasteer-control",
		name: "Metasteer control",
		version: CONTROL_BRIDGE_VERSION,
		description: "Paired approval, host metrics and git-like workspace rewind",
		routes: [
			{
				method: "GET",
				path: "version",
				async handle() {
					return json({
						ok: true,
						version: CONTROL_BRIDGE_VERSION,
						features: CONTROL_BRIDGE_FEATURES,
						hostMetrics: {
							path: "host/metrics",
							schemaVersion: 1,
							fields: [
								"cpu",
								"memory",
								"disk",
								"network",
								"host"
							]
						}
					});
				}
			},
			{
				method: "GET",
				path: "integrations",
				async handle() {
					return json({
						ok: true,
						integrations: [{
							id: "metasteer-context",
							name: "Context Insight",
							version: "0.90.0",
							apiRoutes: [
								"/api/metasteer-context/detail",
								"/api/metasteer-context/intelligence",
								"/api/metasteer-context/memory",
								"/api/metasteer-context/fleet",
								"/api/metasteer-context/skills",
								"/api/metasteer-context/recom"
							],
							description: "External-only context stats, intelligence and persistent memory bank API for Metasteer clients; no DSH UI or prompt hooks"
						}, {
							id: "metasteer-teams",
							name: "Agent Teams",
							version: "0.1.28",
							apiRoutes: [
								"/api/metasteer-teams/teams",
								"/api/metasteer-teams/tasks",
								"/api/metasteer-teams/members"
							],
							description: "Built-in multi-agent team collaboration with captain, members, tasks and messaging"
						}]
					});
				}
			},
			{
				method: "GET",
				path: "workspaces/state",
				async handle(request) {
					ensurePaired(request.deviceId);
					const registry = optionalService(ctx, "workspaceRegistry");
					if (registry === void 0 || typeof registry.list !== "function" || typeof registry.requireState !== "function") {
						try {
							ctx?.logger?.("dsh-mobile")?.warn?.("workspaces/state unavailable: workspaceRegistry missing");
						} catch {}
						return json({
							ok: false,
							error: "workspace-registry-unavailable"
						}, 503);
					}
					try {
						const state = registry.requireState();
						const workspaces = registry.list().map((workspace) => ({
							workspaceId: workspace.id,
							path: workspace.path,
							title: workspace.title,
							sessionIds: workspace.sessionIds,
							createdAt: workspace.createdAt,
							updatedAt: workspace.updatedAt
						}));
						try {
							ctx?.logger?.("dsh-mobile")?.info?.("workspaces/state served %d workspaces, %d archived, %d pinned", workspaces.length, Array.isArray(state?.archivedSessionIds) ? state.archivedSessionIds.length : 0, Array.isArray(state?.pinnedSessionIds) ? state.pinnedSessionIds.length : 0);
						} catch {}
						const rawDefault = state?.defaultWorkspaceId;
						const defaultWorkspaceId = rawDefault && workspaces.some((workspace) => workspace.workspaceId === rawDefault) ? rawDefault : workspaces[0]?.workspaceId;
						if (state !== void 0 && rawDefault !== defaultWorkspaceId) {
							try {
								state.defaultWorkspaceId = defaultWorkspaceId;
							} catch {}
							try {
								ctx?.logger?.("dsh-mobile")?.warn?.("workspaces/state repaired stale default %s -> %s", String(rawDefault), String(defaultWorkspaceId));
							} catch {}
						}
						return json({
							ok: true,
							workspaces,
							archivedSessionIds: Array.isArray(state?.archivedSessionIds) ? state.archivedSessionIds : [],
							pinnedSessionIds: Array.isArray(state?.pinnedSessionIds) ? state.pinnedSessionIds : [],
							defaultWorkspaceId
						});
					} catch (error) {
						const message = error instanceof Error ? error.message : String(error);
						try {
							ctx?.logger?.("dsh-mobile")?.warn?.("workspaces/state failed: %s", message);
						} catch {}
						return json({
							ok: false,
							error: message
						}, 500);
					}
				}
			},
			{
				method: "GET",
				path: "teams/state",
				async handle(request) {
					ensurePaired(request.deviceId);
					const registry = optionalService(ctx, "workspaceRegistry");
					if (registry === void 0 || typeof registry.list !== "function") return json({
						ok: false,
						error: "workspace-registry-unavailable"
					}, 503);
					const collectActivity = request.query?.get?.("archived") === "1" ? ctx.__metasteerTeamsArchivedActivity ?? ctx.__metasteerTeamsActivity : ctx.__metasteerTeamsActivity;
					if (typeof collectActivity !== "function") {
						try {
							ctx?.logger?.("dsh-mobile")?.warn?.("teams/state unavailable: teams integration hook missing");
						} catch {}
						return json({
							ok: false,
							error: "teams-integration-unavailable"
						}, 503);
					}
					try {
						const roots = registry.list().map((workspace) => ({
							workspace: workspace.title,
							workspacePath: workspace.path,
							stateRoot: join(workspace.path, ".metasteer-teams")
						}));
						const teams = await collectActivity(roots);
						try {
							ctx?.logger?.("dsh-mobile")?.info?.("teams/state served %d teams across %d roots", teams.length, roots.length);
						} catch {}
						return json({
							ok: true,
							teams
						});
					} catch (error) {
						const message = error instanceof Error ? error.message : String(error);
						try {
							ctx?.logger?.("dsh-mobile")?.warn?.("teams/state failed: %s", message);
						} catch {}
						return json({
							ok: false,
							error: message
						}, 500);
					}
				}
			},
			{
				method: "POST",
				path: "teams/plan",
				async handle(request) {
					ensurePaired(request.deviceId);
					const hook = ctx.__metasteerTeamsPlan;
					if (typeof hook !== "function") return json({
						ok: false,
						error: "teams-integration-unavailable"
					}, 503);
					const result = await hook(bodyObject(request.body));
					return json(result.body, Number(result.status) || 200);
				}
			},
			{
				method: "POST",
				path: "teams/halt",
				async handle(request) {
					ensurePaired(request.deviceId);
					const hook = ctx.__metasteerTeamsHalt;
					if (typeof hook !== "function") return json({
						ok: false,
						error: "teams-integration-unavailable"
					}, 503);
					const result = await hook(bodyObject(request.body));
					return json(result.body, Number(result.status) || 200);
				}
			},
			{
				method: "POST",
				path: "workspaces/create",
				async handle(request) {
					ensurePaired(request.deviceId);
					const body = bodyObject(request.body);
					const rawName = body.name === void 0 ? void 0 : text(body.name, "name", 80).trim();
					if (rawName !== void 0 && (rawName.length === 0 || rawName.includes("/") || rawName.includes("\\") || rawName.includes(".."))) throw new Error("name is invalid");
					const rawPath = body.path === void 0 ? void 0 : text(body.path, "path", 4096);
					if (rawName === void 0 && rawPath === void 0) throw new Error("name or path is required");
					const requested = rawPath ?? join(homedir(), "DevelopmentProjects", rawName);
					if (!isAbsolute(requested)) throw new Error("path must be absolute");
					const registry = optionalService(ctx, "workspaceRegistry");
					if (registry === void 0 || typeof registry.list !== "function" || typeof registry.create !== "function") return json({
						ok: false,
						error: "workspace-registry-unavailable"
					}, 503);
					let existedBefore = false;
					try {
						existedBefore = (await stat(requested)).isDirectory();
						if (!existedBefore) throw new Error("path exists and is not a directory");
					} catch (error) {
						if (error.code !== "ENOENT") throw error;
					}
					if (!existedBefore) await mkdir(requested, {
						recursive: true,
						mode: 448
					});
					const canonical = await realpath(requested);
					const registeredBefore = registry.list().some((workspace) => workspace.path === canonical);
					const workspace = await registry.create(canonical);
					const listed = registry.list().find((candidate) => candidate.id === workspace.id);
					if (listed === void 0 || listed.path !== canonical) return json({
						ok: false,
						error: "workspace registration was not confirmed",
						workspaceId: workspace.id
					}, 500);
					try {
						ctx?.logger?.("dsh-mobile")?.info?.("workspaces/create %s: path=%s existed=%s registeredBefore=%s", workspace.id, canonical, String(existedBefore), String(registeredBefore));
					} catch {}
					return json({
						ok: true,
						workspace: {
							workspaceId: listed.id,
							path: listed.path,
							title: listed.title,
							sessionIds: listed.sessionIds,
							createdAt: listed.createdAt,
							updatedAt: listed.updatedAt
						},
						created: !registeredBefore,
						directoryCreated: !existedBefore,
						existedBefore,
						verified: true
					});
				}
			},
			{
				method: "POST",
				path: "workspaces/delete",
				async handle(request) {
					ensurePaired(request.deviceId);
					const workspaceId = text(bodyObject(request.body).workspaceId, "workspaceId", 200);
					const registry = optionalService(ctx, "workspaceRegistry");
					if (registry === void 0 || typeof registry.list !== "function" || typeof registry.delete !== "function") return json({
						ok: false,
						error: "workspace-registry-unavailable"
					}, 503);
					const before = registry.list().find((candidate) => candidate.id === workspaceId);
					if (before === void 0) return json({
						ok: false,
						error: "workspace not found",
						workspaceId
					}, 404);
					const deleted = await registry.delete(workspaceId);
					const remaining = registry.list().some((candidate) => candidate.id === workspaceId);
					if (deleted !== true || remaining) return json({
						ok: false,
						error: "workspace deletion was not confirmed",
						workspaceId
					}, 500);
					try {
						ctx?.logger?.("dsh-mobile")?.info?.("workspaces/delete %s: path=%s", workspaceId, before.path);
					} catch {}
					return json({
						ok: true,
						deleted: true,
						workspaceId,
						path: before.path,
						filesRetained: true,
						verified: true
					});
				}
			},
			{
				method: "GET",
				path: "fs/roots",
				async handle(request) {
					ensurePaired(request.deviceId);
					const roots = await hostRoots();
					return json({
						ok: true,
						platform: platform(),
						home: homedir(),
						roots
					});
				}
			},
			{
				method: "GET",
				path: "fs/list",
				async handle(request) {
					ensurePaired(request.deviceId);
					const path = request.query.get("path") ?? void 0;
					const query = (request.query.get("q") ?? "").trim();
					const limitRaw = Number(request.query.get("limit") ?? "300");
					const limit = Number.isSafeInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 500) : 300;
					const roots = path === void 0 ? await hostRoots() : [];
					const listing = path === void 0 ? void 0 : await listDirectory(path, query, limit);
					if (listing?.error !== void 0) return json({
						ok: false,
						error: listing.error,
						platform: platform(),
						home: homedir(),
						roots: [],
						path: listing.path,
						parent: listing.parent,
						entries: [],
						files: [],
						fileCount: 0
					});
					return json({
						ok: true,
						platform: platform(),
						home: homedir(),
						roots,
						path: listing?.path ?? "",
						parent: listing?.parent,
						entries: listing?.entries ?? [],
						files: listing?.files ?? [],
						fileCount: listing?.fileCount ?? 0
					});
				}
			},
			{
				method: "GET",
				path: "fs/search",
				async handle(request) {
					ensurePaired(request.deviceId);
					const root = request.query.get("root") ?? void 0;
					const query = (request.query.get("q") ?? "").trim();
					const limitRaw = Number(request.query.get("limit") ?? "200");
					const found = await searchDirectories(root, query, Number.isSafeInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 400) : 200);
					return json({
						ok: true,
						platform: platform(),
						home: homedir(),
						...found
					});
				}
			},
			{
				method: "POST",
				path: "fs/mkdir",
				async handle(request) {
					ensurePaired(request.deviceId);
					const body = bodyObject(request.body);
					const parent = text(body.parent, "parent", 4096);
					const name = text(body.name, "name", 120).trim();
					if (!isAbsolute(parent)) throw new Error("parent must be absolute");
					if (name.length === 0 || name.includes("/") || name.includes("\\") || name.includes("..")) throw new Error("name is invalid");
					const target = join(resolve(parent), name);
					try {
						await mkdir(target, {
							recursive: true,
							mode: 448
						});
						const canonical = await realpath(target);
						if (!(await stat(canonical)).isDirectory()) return json({
							ok: false,
							error: "not-a-directory:" + target
						}, 200);
						try {
							ctx?.logger?.("dsh-mobile")?.info?.("fs/mkdir %s", canonical);
						} catch {}
						return json({
							ok: true,
							path: canonical,
							created: true,
							verified: true
						});
					} catch (error) {
						const code = error.code;
						return json({
							ok: false,
							error: code === "EACCES" || code === "EPERM" ? `permission-denied:${target}` : code === "ENOENT" ? `not-found:${target}` : `unreadable:${target}`
						}, 200);
					}
				}
			},
			{
				method: "GET",
				path: "host/metrics",
				async handle(request) {
					ensurePaired(request.deviceId);
					return json({
						ok: true,
						...await hostMetrics.sample()
					});
				}
			},
			{
				/**
				* Real remote-reachability state for the app's "continue outside" consent.
				* FRP and account P2P both carry authenticated gateway traffic; they are
				* reported as one usable remote path so the app can pair once and switch
				* between LAN, FRP and P2P without creating separate pair records.
				*/
				method: "GET",
				path: "remote/status",
				async handle(request) {
					ensurePaired(request.deviceId);
					const status = await (remoteStatus?.() ?? Promise.resolve(void 0));
					const frp = status?.frp;
					const p2p = status?.p2p;
					const frpEnabled = frp !== void 0 && frp.enabled === true;
					const frpState = frp === void 0 ? "off" : String(frp.state ?? "off");
					const frpReady = frpEnabled && frpState === "ready";
					const selectedProvider = typeof status?.provider === "string" && status.provider.length > 0 ? status.provider : void 0;
					const providerOrigin = typeof status?.origin === "string" && status.origin.length > 0 ? status.origin : void 0;
					const providerState = typeof status?.state === "string" ? status.state : "off";
					const providerReady = selectedProvider !== void 0 && selectedProvider !== "frp" && status?.running !== false && providerState === "ready" && providerOrigin !== void 0;
					const p2pRecord = p2p !== void 0 && p2p !== null && typeof p2p === "object" ? p2p : void 0;
					const p2pSupported = p2pRecord !== void 0;
					const p2pServerAvailable = p2pRecord !== void 0 && (p2pRecord.available === true || p2pRecord.ready === true);
					const hostAuthorized = status?.remoteAccess?.authorized !== false;
					const p2pAvailable = p2pServerAvailable && hostAuthorized;
					const remoteReady = frpReady || providerReady || p2pAvailable;
					const remotePath = frpReady ? "frp" : providerReady ? selectedProvider : p2pAvailable ? "p2p" : null;
					const entries = [];
					const seenOrigins = /* @__PURE__ */ new Set();
					const addEntry = (origin, kind, verified) => {
						if (typeof origin !== "string" || origin.length === 0 || seenOrigins.has(origin)) return;
						seenOrigins.add(origin);
						entries.push({
							origin,
							kind: typeof kind === "string" && kind.length > 0 ? kind : "remote",
							verified: verified !== false
						});
					};
					const rawEntries = Array.isArray(status?.entries) ? status.entries : [];
					for (const raw of rawEntries) if (raw !== null && typeof raw === "object") {
						const item = raw;
						addEntry(item.origin, item.kind, item.verified);
					}
					const allowedKinds = /* @__PURE__ */ new Set(["lan"]);
					if (frpReady) {
						allowedKinds.add("frp");
						addEntry(frp.origin, "frp", true);
					}
					if (providerReady) {
						allowedKinds.add(selectedProvider);
						addEntry(providerOrigin, selectedProvider, true);
					}
					if (status?.lan?.enabled === true) addEntry(status.lan.origin, "lan", true);
					const filteredEntries = entries.filter((entry) => allowedKinds.has(entry.kind));
					const reason = remoteReady ? remotePath === "frp" ? "frp-ready" : remotePath === "p2p" ? "p2p-ready" : "remote-ready" : !hostAuthorized ? "remote-authorization-required" : selectedProvider !== void 0 && selectedProvider !== "frp" ? providerState === "starting" || providerState === "connecting" ? "remote-starting" : providerState === "error" ? "remote-error" : "remote-off" : !frpEnabled ? p2pSupported ? "p2p-not-available" : "frp-off" : frpState === "starting" || frpState === "connecting" ? "frp-starting" : frpState === "error" ? "frp-error" : frpState === "unavailable" ? "frp-unavailable" : p2pSupported ? "p2p-not-available" : "remote-off";
					return json({
						ok: true,
						remoteReady,
						remotePath,
						...selectedProvider === void 0 ? {} : { provider: selectedProvider },
						...providerReady && providerOrigin !== void 0 ? { origin: providerOrigin } : {},
						...filteredEntries.length === 0 ? {} : { entries: filteredEntries },
						...typeof status?.hostInstanceId === "string" && status.hostInstanceId.length > 0 ? { hostInstanceId: status.hostInstanceId } : {},
						reason,
						connect: {
							preferLan: status?.connect?.preferLan !== false,
							autoReconnect: status?.connect?.autoReconnect !== false
						},
						frp: frp === void 0 ? {
							enabled: false,
							state: "off"
						} : {
							enabled: frpEnabled,
							state: frpState,
							...frp.origin === void 0 ? {} : { origin: frp.origin },
							...frp.verified === void 0 ? {} : { verified: frp.verified },
							...frp.errorCode === void 0 ? {} : { errorCode: frp.errorCode }
						},
						remoteAccess: {
							authorized: hostAuthorized,
							ready: status?.remoteAccess?.ready === true,
							...typeof status?.remoteAccess?.provider === "string" ? { provider: status.remoteAccess.provider } : {}
						},
						p2p: {
							supported: p2pSupported,
							available: p2pAvailable,
							serverAvailable: p2pServerAvailable,
							authorized: hostAuthorized,
							...p2pRecord === void 0 ? {} : {
								...typeof p2pRecord.enabled === "boolean" ? { enabled: p2pRecord.enabled } : {},
								...typeof p2pRecord.ready === "boolean" ? { ready: p2pRecord.ready } : {},
								...typeof p2pRecord.status === "string" ? { status: p2pRecord.status } : {}
							}
						},
						lan: status?.lan === void 0 ? { enabled: false } : {
							enabled: status.lan.enabled === true,
							...status.lan.origin === void 0 ? {} : { origin: status.lan.origin },
							...status.lan.port === void 0 ? {} : { port: status.lan.port }
						},
						checkedAt: Date.now()
					});
				}
			},
			{
				method: "GET",
				path: "changes/summary",
				async handle(request) {
					ensurePaired(request.deviceId);
					const sessionId = text(request.query.get("sessionId"), "sessionId", 200);
					const seq = Number(request.query.get("seq"));
					if (!Number.isSafeInteger(seq) || seq < 0) throw new Error("seq is invalid");
					const changes = resolveWorkspaceChanges(ctx);
					if (changes === void 0 || typeof changes.summary !== "function") return json({
						ok: true,
						available: false,
						reason: "workspace-changes-unavailable"
					});
					try {
						const summary = changes.summary(sessionId, seq);
						if (summary === void 0) return json({
							ok: true,
							available: false,
							reason: "summary-expired"
						});
						return json({
							ok: true,
							available: true,
							summary
						});
					} catch {
						return json({
							ok: true,
							available: false,
							reason: "summary-unavailable"
						});
					}
				}
			},
			{
				method: "GET",
				path: "changes/diff",
				async handle(request) {
					ensurePaired(request.deviceId);
					const sessionId = text(request.query.get("sessionId"), "sessionId", 200);
					const seq = Number(request.query.get("seq"));
					const index = Number(request.query.get("index"));
					if (!Number.isSafeInteger(seq) || seq < 0) throw new Error("seq is invalid");
					if (!Number.isSafeInteger(index) || index < 0) throw new Error("index is invalid");
					const changes = resolveWorkspaceChanges(ctx);
					if (changes === void 0 || typeof changes.summary !== "function" || typeof changes.diff !== "function") return json({
						ok: true,
						available: false,
						reason: "workspace-changes-unavailable"
					});
					try {
						if (changes.summary(sessionId, seq) === void 0) return json({
							ok: true,
							available: false,
							reason: "summary-expired"
						});
						return json({
							ok: true,
							available: true,
							diff: await changes.diff(sessionId, seq, index, new AbortController().signal)
						});
					} catch {
						return json({
							ok: true,
							available: false,
							reason: "diff-unavailable"
						});
					}
				}
			},
			{
				method: "GET",
				path: "file/read",
				async handle(request) {
					ensurePaired(request.deviceId);
					const workspace = request.query.get("workspace") ?? "";
					const path = request.query.get("path") ?? "";
					if (workspace.length === 0 || path.length === 0) throw new Error("missing query");
					const root = await realpath(workspace);
					const rawTarget = isAbsolute(path) ? path : resolve(root, path);
					const target = await realpath(rawTarget);
					if (!inside(root, target)) throw new Error("path is outside workspace");
					const info = await stat(target);
					if (!info.isFile()) throw new Error("not a file");
					if (info.size > 16777216) throw new Error("file is too large");
					return {
						status: 200,
						contentType: {
							".png": "image/png",
							".jpg": "image/jpeg",
							".jpeg": "image/jpeg",
							".gif": "image/gif",
							".webp": "image/webp",
							".pdf": "application/pdf",
							".json": "application/json",
							".md": "text/markdown",
							".txt": "text/plain",
							".swift": "text/plain",
							".ts": "text/plain",
							".js": "text/plain",
							".py": "text/plain",
							".sh": "text/plain",
							".css": "text/plain",
							".html": "text/plain"
						}[extname(target).toLowerCase()] ?? "application/octet-stream",
						body: await readFile(target)
					};
				}
			},
			{
				method: "POST",
				path: "sessions/unarchive",
				async handle(request) {
					ensurePaired(request.deviceId);
					const sessionId = text(bodyObject(request.body).sessionId, "sessionId", 200);
					try {
						return json({
							ok: true,
							unarchived: true,
							sessionId,
							via: await unarchiveSession(ctx, sessionId)
						});
					} catch (error) {
						const message = error instanceof Error ? error.message : String(error);
						try {
							ctx?.logger?.("dsh-mobile")?.warn?.("sessions/unarchive failed for %s: %s", sessionId, message);
						} catch {}
						return json({
							ok: false,
							error: message,
							sessionId
						}, 500);
					}
				}
			},
			{
				method: "POST",
				path: "sessions/delete",
				async handle(request) {
					ensurePaired(request.deviceId);
					const sessionId = text(bodyObject(request.body).sessionId, "sessionId", 200);
					try {
						const dirsBefore = await findSessionDirectories(sessionId);
						if (!(optionalService(ctx, "sessions")?.get?.(sessionId) !== void 0) && dirsBefore.length === 0) return json({
							ok: false,
							error: "session not found",
							sessionId
						}, 404);
						const agentDisposed = await disposeIdleSessionAgent(ctx, sessionId);
						const detached = detachLiveSession(ctx, sessionId);
						const workspaces = await detachWorkspaceRecords(ctx, sessionId);
						const registry = await removeRegistryReferences(ctx, sessionId);
						const files = await deleteSessionFiles(sessionId);
						const cache = await removeProjectionCacheStable(sessionId);
						const remaining = await findSessionDirectories(sessionId);
						if (remaining.length > 0) return json({
							ok: false,
							error: "session directory still exists",
							sessionId,
							remaining
						}, 500);
						try {
							ctx?.logger?.("dsh-mobile")?.info?.("sessions/delete %s: agentDisposed=%s detached=%s workspaces=%d files=%d cache=%d archived=%s pinned=%s", sessionId, String(agentDisposed), String(detached), workspaces, files.length, cache, String(registry.archived), String(registry.pinned));
						} catch {}
						return json({
							ok: true,
							deleted: true,
							sessionId,
							files,
							workspaces,
							cache,
							detached,
							agentDisposed,
							removedArchive: registry.archived,
							removedPin: registry.pinned
						});
					} catch (error) {
						const message = error instanceof Error ? error.message : String(error);
						const status = message.includes("running") ? 409 : 500;
						try {
							ctx?.logger?.("dsh-mobile")?.warn?.("sessions/delete failed for %s: %s", sessionId, message);
						} catch {}
						return json({
							ok: false,
							error: message,
							sessionId
						}, status);
					}
				}
			},
			{
				method: "POST",
				path: "sessions/cleanup",
				async handle(request) {
					ensurePaired(request.deviceId);
					try {
						const result = await cleanupStaleSessionReferences(ctx);
						if (result.archived.length > 0 || result.pinned.length > 0) try {
							ctx?.logger?.("dsh-mobile")?.info?.("sessions/cleanup removed archived=%d pinned=%d cache=%d", result.archived.length, result.pinned.length, result.cache);
						} catch {}
						return json({
							ok: true,
							...result
						});
					} catch (error) {
						return json({
							ok: false,
							error: error instanceof Error ? error.message : String(error)
						}, 500);
					}
				}
			},
			{
				method: "GET",
				path: "approvals",
				async handle(request) {
					ensurePaired(request.deviceId);
					const now = Date.now();
					return json({ approvals: [...pending.values()].map((item) => ({
						id: item.id,
						sessionId: item.sessionId,
						toolName: item.toolName,
						reason: item.reason,
						displayReason: item.displayReason,
						approveLabel: item.approveLabel,
						rejectLabel: item.rejectLabel,
						rememberLabel: item.rememberLabel,
						createdAt: item.createdAt,
						ageMs: now - item.createdAt,
						expiresAt: item.expiresAt,
						remainingMs: Math.max(0, item.expiresAt - now),
						toolCallId: item.toolCallId
					})) });
				}
			},
			{
				method: "POST",
				path: "approvals/decide",
				async handle(request) {
					ensurePaired(request.deviceId);
					const body = bodyObject(request.body);
					const id = text(body.id, "id", 64);
					const outcome = text(body.outcome, "outcome", 32);
					if (outcome !== "allowed-once" && outcome !== "rejected") throw new Error("outcome is invalid");
					const item = pending.get(id);
					if (item === void 0) return json({
						ok: false,
						error: "unknown approval"
					}, 404);
					item.settle(outcome);
					return json({
						ok: true,
						outcome
					});
				}
			},
			{
				method: "POST",
				path: "rewind/snapshot",
				async handle(request) {
					ensurePaired(request.deviceId);
					const body = bodyObject(request.body);
					const workspace = text(body.workspace, "workspace", 4096);
					const sessionId = text(body.sessionId, "sessionId", 200);
					const turn = integer(body.turn, "turn");
					const seq = integer(body.seq, "seq", 0);
					return json({
						ok: true,
						...await rewind.snapshot(workspace, sessionId, turn, seq)
					});
				}
			},
			{
				method: "GET",
				path: "rewind/timeline",
				async handle(request) {
					ensurePaired(request.deviceId);
					const workspace = request.query.get("workspace") ?? "";
					const sessionId = request.query.get("sessionId") ?? "";
					if (workspace.length === 0 || sessionId.length === 0) throw new Error("missing query");
					return json({
						ok: true,
						snapshots: await rewind.timeline(workspace, sessionId)
					});
				}
			},
			{
				method: "GET",
				path: "rewind/diff",
				async handle(request) {
					ensurePaired(request.deviceId);
					const workspace = request.query.get("workspace") ?? "";
					const commit = request.query.get("commit") ?? "";
					const path = request.query.get("path") ?? "";
					if (workspace.length === 0 || commit.length === 0 || path.length === 0) throw new Error("missing query");
					return json({
						ok: true,
						patch: await rewind.diff(workspace, commit, path)
					});
				}
			},
			{
				method: "POST",
				path: "rewind/restore",
				async handle(request) {
					ensurePaired(request.deviceId);
					const body = bodyObject(request.body);
					const workspace = text(body.workspace, "workspace", 4096);
					const sessionId = text(body.sessionId, "sessionId", 200);
					const commit = text(body.commit, "commit", 64);
					const rawPaths = body.paths;
					if (rawPaths !== void 0 && (!Array.isArray(rawPaths) || rawPaths.some((item) => typeof item !== "string"))) throw new Error("paths is invalid");
					return json({
						ok: true,
						...await rewind.restore(workspace, sessionId, commit, rawPaths)
					});
				}
			},
			{
				method: "GET",
				path: "providers/harness",
				async handle(request) {
					ensurePaired(request.deviceId);
					try {
						return json(listHarnessProviders(ctx));
					} catch (error) {
						return json({
							ok: false,
							error: error instanceof Error ? error.message : String(error)
						}, 503);
					}
				}
			},
			{
				method: "POST",
				path: "providers/harness/chat",
				async handle(request) {
					ensurePaired(request.deviceId);
					let body = {};
					try {
						body = bodyObject(request.body);
						const provider = typeof body.provider === "string" ? body.provider : "";
						const model = typeof body.model === "string" ? body.model : "";
						try {
							ctx?.logger?.("dsh-mobile")?.info?.("providers/harness/chat hit provider=%s model=%s", provider, model);
						} catch {}
						return json(await chatWithHarnessModel(ctx, body));
					} catch (error) {
						const message = error instanceof Error ? error.message : String(error);
						try {
							ctx?.logger?.("dsh-mobile")?.warn?.("providers/harness/chat failed: %s", message);
						} catch {}
						return json({
							ok: false,
							error: message
						});
					}
				}
			},
			{
				method: "POST",
				path: "providers/harness/sync",
				async handle(request) {
					ensurePaired(request.deviceId);
					try {
						const body = bodyObject(request.body);
						const result = await upsertHarnessProvider(ctx, body);
						return json({
							ok: true,
							providerId: body.providerId,
							route: result.route,
							modelCount: result.profile?.models?.length ?? 0
						});
					} catch (error) {
						return json({
							ok: false,
							error: error instanceof Error ? error.message : String(error)
						}, 400);
					}
				}
			},
			{
				method: "POST",
				path: "providers/harness/sync-all",
				async handle(request) {
					ensurePaired(request.deviceId);
					try {
						return json(await syncAllHarnessProviders(ctx, bodyObject(request.body).providers));
					} catch (error) {
						return json({
							ok: false,
							error: error instanceof Error ? error.message : String(error)
						}, 400);
					}
				}
			},
			{
				method: "POST",
				path: "providers/harness/remove",
				async handle(request) {
					ensurePaired(request.deviceId);
					try {
						return json({
							ok: true,
							...await removeHarnessProvider(ctx, text(bodyObject(request.body).providerId, "providerId", 64))
						});
					} catch (error) {
						return json({
							ok: false,
							error: error instanceof Error ? error.message : String(error)
						}, 400);
					}
				}
			},
			{
				method: "GET",
				path: "harness/catalog",
				async handle(request) {
					ensurePaired(request.deviceId);
					const inspect = optionalService(ctx, "cordisInspect");
					const [runtime, services, events, configs] = await Promise.all([
						harnessInspect(ctx, "Runtime", "getVersion", void 0, request.signal).catch((error) => ({ error: errorText(error) })),
						harnessInspect(ctx, "Service", "listService", void 0, request.signal).catch((error) => ({ error: errorText(error) })),
						harnessInspect(ctx, "Event", "listEvents", void 0, request.signal).catch((error) => ({ error: errorText(error) })),
						harnessInspect(ctx, "Config", "listConfigs", {
							offset: 0,
							limit: 100
						}, request.signal).catch((error) => ({ error: errorText(error) }))
					]);
					const rpc = harnessRpcDescriptors(ctx);
					const tools = harnessToolDefinitions(ctx);
					let agents = [];
					try {
						const registry = optionalService(ctx, "agents");
						if (registry !== void 0 && typeof registry.list === "function") agents = registry.list() ?? [];
					} catch {}
					let providers = [];
					try {
						if (inspect !== void 0 && typeof inspect.list === "function") providers = inspect.list() ?? [];
					} catch {}
					const liveServiceKeys = harnessLiveServiceKeys(ctx);
					const cataloguedServices = services?.services;
					const cataloguedEvents = events?.events;
					return json({
						ok: true,
						schemaVersion: 1,
						generatedAt: (/* @__PURE__ */ new Date()).toISOString(),
						runtime,
						counts: {
							services: Array.isArray(cataloguedServices) ? cataloguedServices.length : liveServiceKeys.length,
							liveServices: liveServiceKeys.length,
							events: Array.isArray(cataloguedEvents) ? cataloguedEvents.length : null,
							rpcEndpoints: rpc.length,
							tools: tools.length,
							liveAgents: agents.length,
							providers: providers.length
						},
						capabilities: {
							catalog: "harness/catalog",
							services: "harness/services?key=",
							events: "harness/events?name=",
							configs: "harness/configs",
							providers: "harness/providers",
							inspect: "POST harness/inspect",
							rpc: "harness/rpc",
							rpcInvoke: "POST harness/rpc/invoke",
							tools: "harness/tools",
							toolsExecute: "POST harness/tools/execute",
							snapshot: "harness/snapshot",
							rawHttp: "/api（官方 Typert 网关，经主机登录态代理）",
							rawWs: "/api/remote.mux（官方 remote.mux，支持全部 follow/cancel 流）",
							streamRpc: "open /api/remote.mux + {type:open,endpoint,payload:{args}}，item 帧为下行、item/end 帧为上行",
							settingsWrite: "POST settings/replace | settings/mutate | settings/update",
							plugins: "pluginManager/* + pluginMarket/*",
							jobs: "job/list | job/kill | job/follow",
							schedule: "schedule/list | schedule/catalog | schedule/view | schedule/history | schedule/create | schedule/edit | schedule/run | schedule/deleteInactive",
							deliverables: "deliverables/* 与 presented/artifacts 投影",
							workflow: "workflow/* 与 workflowRuns 投影",
							quotes: "message-quotes 投影与 session-reference",
							feedback: "messageFeedback/put | delete | list",
							actionCards: "actionCards/act | action-cards/decision",
							subagents: "subagents/* | subagent/*",
							agentPresets: "agentPresets/list | read | select | composed",
							autoReview: "auto-review 事件/投影",
							cua: "cuaAccess/* 与 cua/cua_run_code 工具",
							readAloud: "readAloud/configure | plan | synthesize | follow | sample",
							terminal: "terminal/create | attach | watch | list | close | rename | shells | environment | handBack",
							workspaceFiles: "workspaceFiles/list | read | readBytes | search | stat | changes",
							skills: "skills/list",
							connectors: "connectors/* + connectorAccounts/* + mcpManager/*",
							sessionSearch: "session/search | session/title | session/fork | session/attachment",
							fileUploads: "fileUploads/upload + fileReferences/list"
						},
						liveServiceKeys
					});
				}
			},
			{
				method: "GET",
				path: "harness/services",
				async handle(request) {
					ensurePaired(request.deviceId);
					try {
						const key = request.query.get("key") ?? void 0;
						return json({
							ok: true,
							...await harnessInspect(ctx, "Service", "listService", key === void 0 ? void 0 : { service: key }, request.signal)
						});
					} catch (error) {
						return json({
							ok: false,
							error: errorText(error)
						}, 400);
					}
				}
			},
			{
				method: "GET",
				path: "harness/events",
				async handle(request) {
					ensurePaired(request.deviceId);
					try {
						const name = request.query.get("name") ?? void 0;
						return json({
							ok: true,
							...await harnessInspect(ctx, "Event", "listEvents", name === void 0 ? void 0 : { event: name }, request.signal)
						});
					} catch (error) {
						return json({
							ok: false,
							error: errorText(error)
						}, 400);
					}
				}
			},
			{
				method: "GET",
				path: "harness/configs",
				async handle(request) {
					ensurePaired(request.deviceId);
					try {
						const entry = request.query.get("entry") ?? void 0;
						const name = request.query.get("name") ?? void 0;
						const offsetRaw = request.query.get("offset");
						const limitRaw = request.query.get("limit");
						const input = {};
						if (entry !== void 0) input.entry = entry;
						if (name !== void 0) input.name = name;
						if (offsetRaw !== null) input.offset = integer(Number(offsetRaw), "offset", 0);
						if (limitRaw !== null) input.limit = Math.min(100, integer(Number(limitRaw), "limit", 1));
						return json({
							ok: true,
							...await harnessInspect(ctx, "Config", "listConfigs", input, request.signal)
						});
					} catch (error) {
						return json({
							ok: false,
							error: errorText(error)
						}, 400);
					}
				}
			},
			{
				method: "GET",
				path: "harness/providers",
				async handle(request) {
					ensurePaired(request.deviceId);
					const inspect = optionalService(ctx, "cordisInspect");
					if (inspect === void 0 || typeof inspect.list !== "function") return json({
						ok: false,
						error: "cordisInspect service is unavailable",
						providers: []
					}, 503);
					return json({
						ok: true,
						providers: inspect.list() ?? []
					});
				}
			},
			{
				method: "GET",
				path: "harness/rpc",
				async handle(request) {
					ensurePaired(request.deviceId);
					const endpoints = harnessRpcDescriptors(ctx);
					const endpoint = request.query.get("endpoint");
					if (endpoint !== null && endpoint.length > 0) {
						const found = endpoints.filter((item) => item.endpoint === endpoint);
						if (found.length === 0) return json({
							ok: false,
							error: `RPC endpoint not found: ${endpoint}`,
							endpoints: []
						}, 404);
						return json({
							ok: true,
							endpoints: found
						});
					}
					const namespace = request.query.get("namespace");
					const filtered = namespace !== null && namespace.length > 0 ? endpoints.filter((item) => item.namespace === namespace) : endpoints;
					return json({
						ok: true,
						count: filtered.length,
						endpoints: filtered
					});
				}
			},
			{
				method: "GET",
				path: "harness/tools",
				async handle(request) {
					ensurePaired(request.deviceId);
					try {
						const sessionId = request.query.get("sessionId") ?? void 0;
						const agent = sessionId === void 0 ? void 0 : harnessAgent(ctx, sessionId);
						if (sessionId !== void 0 && agent === void 0) return json({
							ok: false,
							error: `live agent not found: ${sessionId}`,
							tools: []
						}, 404);
						const tools = harnessToolDefinitions(ctx, agent);
						return json({
							ok: true,
							sessionId: sessionId ?? null,
							count: tools.length,
							tools
						});
					} catch (error) {
						return json({
							ok: false,
							error: errorText(error),
							tools: []
						}, 400);
					}
				}
			},
			{
				method: "POST",
				path: "harness/tools/execute",
				async handle(request) {
					ensurePaired(request.deviceId);
					try {
						const body = bodyObject(request.body);
						const name = text(body.name, "name", 256);
						const callId = typeof body.callId === "string" && body.callId.length > 0 && body.callId.length <= 256 ? body.callId : `mobile-tool-${randomUUID()}`;
						let argsText;
						if (typeof body.args === "string") {
							JSON.parse(body.args);
							argsText = body.args;
						} else argsText = JSON.stringify(body.args ?? {});
						const sessionId = typeof body.sessionId === "string" && body.sessionId.length > 0 ? body.sessionId : void 0;
						const agent = sessionId === void 0 ? void 0 : harnessAgent(ctx, sessionId);
						if (sessionId !== void 0 && agent === void 0) return json({
							ok: false,
							error: `live agent not found: ${sessionId}`,
							callId
						}, 404);
						const tools = optionalService(ctx, "tools");
						if (tools === void 0 || typeof tools.execute !== "function") return json({
							ok: false,
							error: "tools service is unavailable",
							callId
						}, 503);
						const batch = await tools.execute({
							calls: [{
								type: "tool-call",
								id: callId,
								name,
								arguments: argsText
							}],
							signal: request.signal,
							...agent === void 0 ? {} : { agent }
						});
						const outcome = batch?.results?.[0]?.result;
						return json({
							ok: outcome !== void 0 && outcome.isError !== true,
							callId,
							isError: outcome?.isError === true,
							result: outcome ?? null,
							results: batch?.results ?? [],
							additionalContexts: batch?.additionalContexts ?? [],
							concluded: batch?.concluded === true
						});
					} catch (error) {
						return json({
							ok: false,
							error: errorText(error),
							detail: harnessErrorDetail(error)
						}, 400);
					}
				}
			},
			{
				method: "POST",
				path: "harness/rpc/invoke",
				async handle(request) {
					ensurePaired(request.deviceId);
					try {
						const body = bodyObject(request.body);
						let namespace;
						let method;
						const endpoint = typeof body.endpoint === "string" ? body.endpoint : "";
						if (endpoint.includes("/")) {
							const cut = endpoint.indexOf("/");
							namespace = endpoint.slice(0, cut);
							method = endpoint.slice(cut + 1);
						} else {
							namespace = text(body.namespace, "namespace", 128);
							method = text(body.method, "method", 128);
						}
						if (namespace.length === 0 || method.length === 0) throw new Error("namespace/method is invalid");
						let args;
						if (typeof body.args === "string") {
							const parsed = JSON.parse(body.args);
							if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("args must be an object");
							args = parsed;
						} else if (body.args === void 0 || body.args === null) args = {};
						else if (typeof body.args === "object" && !Array.isArray(body.args)) args = body.args;
						else throw new Error("args must be an object");
						const gateway = optionalService(ctx, "typertGateway");
						const connection = optionalService(ctx, "connection");
						if (gateway === void 0 || typeof gateway.invoke !== "function" || connection === void 0 || typeof connection.createPeer !== "function") return json({
							ok: false,
							error: "typertGateway/connection service is unavailable"
						}, 503);
						const peer = connection.createPeer({
							principal: { kind: "owner" },
							interactions: "answer"
						});
						try {
							const result = await gateway.invoke({
								namespace,
								method,
								args,
								peer,
								signal: request.signal
							});
							return json({
								ok: true,
								endpoint: `${namespace}/${method}`,
								result
							});
						} finally {
							await Promise.resolve(peer.dispose?.()).catch(() => void 0);
						}
					} catch (error) {
						return json({
							ok: false,
							error: errorText(error),
							detail: harnessErrorDetail(error)
						}, 400);
					}
				}
			},
			{
				method: "POST",
				path: "harness/inspect",
				async handle(request) {
					ensurePaired(request.deviceId);
					try {
						const body = bodyObject(request.body);
						const platform = body.platform === "client" ? "client" : "host";
						const provider = text(body.provider, "provider", 128);
						const method = text(body.method, "method", 128);
						let input = body.input;
						if (typeof input === "string") try {
							input = JSON.parse(input);
						} catch {
							throw new Error("input must be JSON");
						}
						const sessionId = typeof body.sessionId === "string" && body.sessionId.length > 0 ? body.sessionId : void 0;
						const agent = sessionId === void 0 ? void 0 : harnessAgent(ctx, sessionId);
						if (platform === "client" && agent === void 0) return json({
							ok: false,
							error: "client inspect requires a live sessionId / page"
						}, 400);
						return json({
							ok: true,
							platform,
							provider,
							method,
							result: await harnessInspect(ctx, provider, method, input, request.signal, platform, agent)
						});
					} catch (error) {
						return json({
							ok: false,
							error: errorText(error),
							detail: harnessErrorDetail(error)
						}, 400);
					}
				}
			},
			{
				method: "GET",
				path: "harness/snapshot",
				async handle(request) {
					ensurePaired(request.deviceId);
					const [runtime, services, events, configs] = await Promise.all([
						harnessInspect(ctx, "Runtime", "getVersion", void 0, request.signal).catch((error) => ({ error: errorText(error) })),
						harnessInspect(ctx, "Service", "listService", void 0, request.signal).catch((error) => ({ error: errorText(error) })),
						harnessInspect(ctx, "Event", "listEvents", void 0, request.signal).catch((error) => ({ error: errorText(error) })),
						harnessInspect(ctx, "Config", "listConfigs", {
							offset: 0,
							limit: 100
						}, request.signal).catch((error) => ({ error: errorText(error) }))
					]);
					let providers = [];
					try {
						const inspect = optionalService(ctx, "cordisInspect");
						if (inspect !== void 0 && typeof inspect.list === "function") providers = inspect.list() ?? [];
					} catch {}
					let agents = [];
					try {
						const registry = optionalService(ctx, "agents");
						if (registry !== void 0 && typeof registry.list === "function") agents = (registry.list() ?? []).map((agent) => ({
							sessionId: agent?.session?.id ?? agent?.id ?? null,
							status: agent?.status ?? null
						}));
					} catch {}
					return json({
						ok: true,
						schemaVersion: 1,
						generatedAt: (/* @__PURE__ */ new Date()).toISOString(),
						runtime,
						liveServiceKeys: harnessLiveServiceKeys(ctx),
						providers,
						liveAgents: agents,
						rpc: harnessRpcDescriptors(ctx),
						tools: harnessToolDefinitions(ctx),
						services,
						events,
						configs
					});
				}
			}
		]
	};
	const unregister = mobileAccess.registerExtension(definition);
	return () => {
		if (typeof off === "function") off();
		unregister();
		for (const item of pending.values()) item.settle("cancelled");
	};
}
function approvalDisplayReason(request) {
	const candidates = [
		request?.displayReason,
		request?.display?.reason,
		request?.reasonText,
		request?.title
	];
	for (const candidate of candidates) {
		if (typeof candidate === "string" && candidate.trim().length > 0 && candidate.length <= 2e3) return candidate.trim();
		if (candidate !== null && typeof candidate === "object") {
			const record = candidate;
			const nested = record.zh ?? record["zh-CN"] ?? record.en;
			if (typeof nested === "string" && nested.trim().length > 0) return nested.trim();
		}
	}
}
function approvalToolCallId(request) {
	const candidates = [
		request?.toolCallId,
		request?.callId,
		request?.toolCall?.id,
		request?.toolCall?.callId,
		request?.tool?.callId,
		request?.tool?.id,
		request?.call?.id,
		request?.source?.callId
	];
	for (const candidate of candidates) if (typeof candidate === "string" && candidate.length > 0 && candidate.length <= 256) return candidate;
	return null;
}
/**
* Host 的服务上下文有两种形态：直接属性（ctx.workspaceChanges）和按名解析。
* 当服务尚未注册时，属性读取可能抛异常；这里必须降级成 undefined，
* 让路由始终返回 200 + available:false，而不是把 500 漏给 App。
*/
function resolveWorkspaceChanges(ctx) {
	try {
		const direct = ctx?.workspaceChanges;
		if (direct !== void 0) return direct;
	} catch {}
	try {
		if (typeof ctx?.get === "function") return ctx.get("workspaceChanges");
	} catch {}
}
function ensurePaired(deviceId) {
	if (typeof deviceId !== "string" || deviceId.length === 0) throw new Error("not paired");
}
//#endregion
//#region src/integration-bridge.ts
async function loadModule(path) {
	try {
		const mod = await import(path);
		if (typeof mod.apply === "function" && typeof mod.name === "string") return {
			apply: mod.apply,
			name: mod.name,
			inject: Array.isArray(mod.inject) ? mod.inject : []
		};
	} catch (error) {}
	return null;
}
async function installIntegrations(ctx, logger) {
	const installed = [];
	const metasteerTeams = await loadModule("./integrations/metasteer-teams/index.mjs");
	if (metasteerTeams !== null) try {
		await metasteerTeams.apply(ctx, {});
		installed.push(metasteerTeams.name);
		logger.info("%s plugin integrated into dsh-yuyuan-m", metasteerTeams.name);
	} catch (error) {
		logger.warn("%s integration failed: %s", metasteerTeams.name, String(error));
	}
	else logger.warn("metasteer-teams module not found or invalid");
	const metasteerContext = await loadModule("./integrations/metasteer-context/host/index.mjs");
	if (metasteerContext !== null) try {
		await metasteerContext.apply(ctx, {});
		installed.push(metasteerContext.name);
		logger.info("%s plugin integrated into dsh-yuyuan-m", metasteerContext.name);
	} catch (error) {
		logger.warn("%s integration failed: %s", metasteerContext.name, String(error));
	}
	else logger.warn("metasteer-context module not found or invalid");
	return installed;
}
//#endregion
//#region src/funnel.ts
const MAX_PROTOCOL_LINE_BYTES = 16384;
const FUNNEL_START_TIMEOUT_MS = 45e3;
function publicStatus$1(status) {
	return Object.freeze({
		enabled: status.enabled,
		state: status.state,
		...status.origin === void 0 ? {} : { origin: status.origin },
		...status.loginUrl === void 0 ? {} : { loginUrl: status.loginUrl },
		...status.setupUrl === void 0 ? {} : { setupUrl: status.setupUrl },
		...status.errorCode === void 0 ? {} : { errorCode: status.errorCode }
	});
}
const FUNNEL_SETUP_URLS = /* @__PURE__ */ new Set(["https://tailscale.com/s/no-funnel", "https://tailscale.com/s/https"]);
function parseSetupUrl(value) {
	if (value === void 0) return void 0;
	if (typeof value !== "string" || value.length > 2048) throw new Error("invalid_sidecar_protocol");
	const url = new URL(value);
	const normalized = url.toString().replace(/\/$/u, "");
	const officialInteractive = url.protocol === "https:" && url.hostname === "login.tailscale.com" && url.port === "" && url.username === "" && url.password === "";
	if (!FUNNEL_SETUP_URLS.has(normalized) && !officialInteractive) throw new Error("invalid_sidecar_protocol");
	return officialInteractive ? url.toString() : normalized;
}
function parseOrigin(value) {
	if (typeof value !== "string" || value.length > 512) throw new Error("invalid_funnel_origin");
	let url;
	try {
		url = new URL(value);
	} catch {
		throw new Error("invalid_funnel_origin");
	}
	if (url.protocol !== "https:" || !url.hostname.endsWith(".ts.net") || url.port !== "" || url.pathname !== "/" || url.search !== "" || url.hash !== "" || url.username !== "" || url.password !== "") throw new Error("invalid_funnel_origin");
	return url.origin;
}
/** Parse one sidecar protocol line while restricting every browser-opened URL. */
function parseFunnelEvent(line) {
	if (Buffer.byteLength(line, "utf8") === 0 || Buffer.byteLength(line, "utf8") > MAX_PROTOCOL_LINE_BYTES) throw new Error("invalid_sidecar_protocol");
	let value;
	try {
		value = JSON.parse(line);
	} catch {
		throw new Error("invalid_sidecar_protocol");
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("invalid_sidecar_protocol");
	const record = value;
	if (record.version !== 1 || typeof record.type !== "string") throw new Error("invalid_sidecar_protocol");
	if (record.type === "login") {
		if (typeof record.url !== "string" || record.url.length > 2048) throw new Error("invalid_sidecar_protocol");
		const url = new URL(record.url);
		if (url.protocol !== "https:" || url.hostname !== "login.tailscale.com") throw new Error("invalid_sidecar_protocol");
		return Object.freeze({
			version: 1,
			type: "login",
			url: url.toString()
		});
	}
	if (record.type === "ready" || record.type === "serving") return Object.freeze({
		version: 1,
		type: record.type,
		origin: parseOrigin(record.origin)
	});
	if (record.type === "error") {
		if (typeof record.code !== "string" || !/^[a-z][a-z0-9_]{0,63}$/u.test(record.code)) throw new Error("invalid_sidecar_protocol");
		const setupUrl = parseSetupUrl(record.url);
		return Object.freeze({
			version: 1,
			type: "error",
			code: record.code,
			...setupUrl === void 0 ? {} : { url: setupUrl }
		});
	}
	throw new Error("invalid_sidecar_protocol");
}
function withoutProvisioningSecrets(environment) {
	const blocked = /* @__PURE__ */ new Set([
		"TS_AUTHKEY",
		"TAILSCALE_AUTHKEY",
		"TS_OAUTH_CLIENT_SECRET"
	]);
	return Object.fromEntries(Object.entries(environment).filter(([name]) => !blocked.has(name.toUpperCase())));
}
/** Owns the source-built tsnet sidecar, remote gateway, and persisted remote switch. */
var FunnelController = class {
	options;
	enabled = false;
	initialized = false;
	disposed = false;
	child;
	gatewayValue;
	generation = 0;
	buffer = "";
	latest = publicStatus$1({
		enabled: false,
		state: "off"
	});
	queue = Promise.resolve();
	closeTask;
	startTimer;
	ownedRoot;
	constructor(options) {
		this.options = options;
		if (!isAbsolute(options.executable) || !isAbsolute(options.stateDirectory)) throw new Error("Funnel paths must be absolute");
		this.ownedRoot = options.ownedRoot ?? dirname(resolve(options.stateDirectory));
		if (!isAbsolute(this.ownedRoot) || resolve(this.ownedRoot) === resolve(options.stateDirectory)) throw new Error("Funnel state must be a child of its owned root");
	}
	/** Restore the remote switch without coupling it to LAN availability. */
	async initialize(initialState) {
		try {
			await this.assertStateParents();
		} catch (_error) {
			this.enabled = false;
			this.initialized = true;
			this.publish({
				enabled: false,
				state: "unavailable",
				errorCode: "funnel_state_invalid"
			});
			return;
		}
		const state = initialState ?? await this.options.store.load();
		this.enabled = state.enabled;
		this.initialized = true;
		if (this.enabled) await this.start();
		else this.publish({
			enabled: false,
			state: "off"
		});
	}
	/** Return the currently attached authenticated remote gateway. */
	gateway() {
		return this.gatewayValue;
	}
	/** Return state safe for the local desktop control UI. */
	status() {
		return publicStatus$1(this.latest);
	}
	/** Enable or disable Funnel without changing the LAN listener. */
	async setEnabled(enabled) {
		if (!this.initialized || this.disposed) throw new Error("Funnel controller is unavailable");
		await this.enqueue(async () => {
			const ownsResources = this.child !== void 0 || this.gatewayValue !== void 0;
			if (this.enabled === enabled && (enabled ? this.child !== void 0 : !ownsResources && this.latest.state === "off")) return;
			if (!enabled) {
				try {
					await this.assertStateParents();
				} catch (error) {
					try {
						await this.stop();
					} catch (cleanupError) {
						this.publish({
							enabled: this.enabled,
							state: "error",
							errorCode: "funnel_cleanup_failed"
						});
						throw new AggregateError([error, cleanupError], "Funnel state validation and cleanup failed");
					}
					this.publish({
						enabled: this.enabled,
						state: "unavailable",
						errorCode: "funnel_state_invalid"
					});
					throw error;
				}
				await this.options.store.save({
					version: 1,
					enabled: false
				});
				this.enabled = false;
				try {
					await this.stop();
				} catch (error) {
					this.publish({
						enabled: false,
						state: "error",
						errorCode: "funnel_cleanup_failed"
					});
					throw error;
				}
				this.publish({
					enabled: false,
					state: "off"
				});
				return;
			}
			try {
				await this.assertStateParents();
			} catch (error) {
				this.publish({
					enabled: this.enabled,
					state: "unavailable",
					errorCode: "funnel_state_invalid"
				});
				throw error;
			}
			await this.options.store.save({
				version: 1,
				enabled: true
			});
			this.enabled = true;
			if (ownsResources) await this.stop();
			await this.start();
		});
		return this.status();
	}
	/** Restart a failed or interrupted Funnel session while retaining sign-in state. */
	async reconnect() {
		if (!this.initialized || this.disposed) throw new Error("Funnel controller is unavailable");
		await this.enqueue(async () => {
			try {
				await this.assertStateParents();
			} catch (error) {
				this.publish({
					enabled: this.enabled,
					state: "unavailable",
					errorCode: "funnel_state_invalid"
				});
				throw error;
			}
			if (!this.enabled) {
				await this.options.store.save({
					version: 1,
					enabled: true
				});
				this.enabled = true;
			}
			await this.stop();
			await this.start();
		});
		return this.status();
	}
	/** Disable Funnel and remove only its private Tailscale node state. */
	async reset() {
		if (!this.initialized || this.disposed) throw new Error("Funnel controller is unavailable");
		await this.enqueue(async () => {
			try {
				await assertManagedParents(this.ownedRoot, this.options.stateDirectory, "funnel");
				const selected = await lstat(this.options.stateDirectory).catch((error) => {
					if (error.code !== "ENOENT") throw error;
				});
				if (selected !== void 0 && (selected.isSymbolicLink() || !selected.isDirectory())) await removeManagedTree(this.ownedRoot, this.options.stateDirectory, "funnel");
			} catch (error) {
				this.publish({
					enabled: this.enabled,
					state: "off",
					errorCode: "funnel_state_invalid"
				});
				throw error;
			}
			await this.options.store.save({
				version: 1,
				enabled: false
			});
			this.enabled = false;
			await this.stop();
			try {
				await removeManagedTree(this.ownedRoot, this.options.stateDirectory, "funnel");
				await this.assertStateParents();
				await this.options.store.save({
					version: 1,
					enabled: false
				});
			} catch (error) {
				this.publish({
					enabled: false,
					state: "off",
					errorCode: "funnel_state_invalid"
				});
				throw error;
			}
			this.publish({
				enabled: false,
				state: "off"
			});
		});
		return this.status();
	}
	/** Stop all remote resources without modifying the remembered switch. */
	close() {
		if (this.closeTask !== void 0) return this.closeTask;
		this.disposed = true;
		const task = this.enqueue(() => this.stop());
		this.closeTask = task.catch((error) => {
			this.closeTask = void 0;
			throw error;
		});
		return this.closeTask;
	}
	enqueue(operation) {
		const task = this.queue.then(operation, operation);
		this.queue = task.then(() => void 0, () => void 0);
		return task;
	}
	publish(status) {
		this.latest = publicStatus$1(status);
		try {
			this.options.onStatus?.(this.status());
		} catch {}
	}
	async assertStateParents() {
		await assertManagedParents(this.ownedRoot, this.options.stateDirectory, "funnel");
		try {
			const entry = await lstat(this.options.stateDirectory);
			if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error("funnel_path_invalid");
		} catch (error) {
			if (error.code !== "ENOENT") throw error;
		}
	}
	async start() {
		const generation = ++this.generation;
		let entry;
		try {
			entry = await lstat(this.options.executable);
		} catch {
			this.publish({
				enabled: true,
				state: "unavailable",
				errorCode: "component_missing"
			});
			return;
		}
		if (!entry.isFile() || entry.isSymbolicLink()) {
			this.publish({
				enabled: true,
				state: "unavailable",
				errorCode: "component_invalid"
			});
			return;
		}
		try {
			await this.assertStateParents();
			await ensureManagedDirectory(this.ownedRoot, this.options.stateDirectory, "funnel");
		} catch (_error) {
			this.publish({
				enabled: true,
				state: "unavailable",
				errorCode: "funnel_state_invalid"
			});
			return;
		}
		this.buffer = "";
		this.publish({
			enabled: true,
			state: "starting"
		});
		const child = spawn(this.options.executable, [
			"--state-dir",
			resolve(this.options.stateDirectory),
			"--hostname",
			this.options.hostname
		], {
			env: withoutProvisioningSecrets(process.env),
			shell: false,
			stdio: [
				"pipe",
				"pipe",
				"pipe"
			],
			windowsHide: true
		});
		this.child = child;
		this.clearStartTimer();
		this.startTimer = setTimeout(() => {
			this.enqueue(() => this.failGeneration(generation, "funnel_start_timeout"));
		}, FUNNEL_START_TIMEOUT_MS);
		this.startTimer.unref();
		child.stderr.resume();
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk) => {
			this.consume(generation, String(chunk));
		});
		child.once("error", () => {
			this.enqueue(() => this.failGeneration(generation, "sidecar_launch_failed"));
		});
		child.once("close", (code) => {
			if (generation !== this.generation || this.child !== child) return;
			this.child = void 0;
			if (this.enabled) this.enqueue(() => this.failGeneration(generation, code === 0 ? "sidecar_stopped" : "sidecar_exited"));
		});
	}
	consume(generation, chunk) {
		if (generation !== this.generation) return;
		this.buffer += chunk;
		if (Buffer.byteLength(this.buffer, "utf8") > MAX_PROTOCOL_LINE_BYTES && !this.buffer.includes("\n")) {
			this.enqueue(() => this.failGeneration(generation, "invalid_sidecar_protocol"));
			return;
		}
		while (true) {
			const newline = this.buffer.indexOf("\n");
			if (newline < 0) return;
			const line = this.buffer.slice(0, newline).replace(/\r$/u, "");
			this.buffer = this.buffer.slice(newline + 1);
			let event;
			try {
				event = parseFunnelEvent(line);
			} catch {
				this.enqueue(() => this.failGeneration(generation, "invalid_sidecar_protocol"));
				return;
			}
			this.enqueue(() => this.handleEvent(generation, event));
		}
	}
	async handleEvent(generation, event) {
		if (generation !== this.generation || !this.enabled) return;
		this.clearStartTimer();
		if (event.type === "login") {
			this.publish({
				enabled: true,
				state: "needs-login",
				loginUrl: event.url
			});
			return;
		}
		if (event.type === "error") {
			await this.failGeneration(generation, event.code ?? "funnel_failed", event.url);
			return;
		}
		const origin = parseOrigin(event.origin);
		if (event.type === "ready") {
			let gateway;
			try {
				await this.gatewayValue?.close();
				this.gatewayValue = void 0;
				gateway = await this.options.createGateway(origin);
			} catch {
				await this.failGeneration(generation, "gateway_start_failed");
				return;
			}
			if (generation !== this.generation || !this.enabled) {
				await gateway.close();
				return;
			}
			this.gatewayValue = gateway;
			const address = gateway.address();
			const child = this.child;
			if (child === void 0) {
				await this.failGeneration(generation, "sidecar_stopped");
				return;
			}
			child.stdin.write(`${JSON.stringify({
				version: 1,
				type: "serve",
				target: `http://${address.host}:${String(address.port)}`
			})}\n`, (error) => {
				if (error !== null && error !== void 0) this.enqueue(() => this.failGeneration(generation, "control_channel_failed"));
			});
			this.publish({
				enabled: true,
				state: "connecting",
				origin
			});
			return;
		}
		this.publish({
			enabled: true,
			state: "ready",
			origin
		});
	}
	async failGeneration(generation, code, setupUrl) {
		if (generation !== this.generation) return;
		++this.generation;
		try {
			await this.stopProcessAndGateway();
		} catch (_error) {
			this.publish({
				enabled: this.enabled,
				state: "error",
				errorCode: "funnel_cleanup_failed"
			});
			return;
		}
		if (this.enabled) this.publish({
			enabled: true,
			state: "error",
			errorCode: code,
			...setupUrl === void 0 ? {} : { setupUrl }
		});
	}
	async stop() {
		++this.generation;
		await this.stopProcessAndGateway();
	}
	async stopProcessAndGateway() {
		this.clearStartTimer();
		const child = this.child;
		const gateway = this.gatewayValue;
		await settleRemoteResources([async () => {
			child?.stdin.end();
			if (child !== void 0 && child.exitCode === null) await terminateRemoteProcess(child);
			if (this.child === child) this.child = void 0;
		}, async () => {
			if (gateway !== void 0) {
				await gateway.close();
				if (this.gatewayValue === gateway) this.gatewayValue = void 0;
			}
		}], "Funnel resource cleanup failed");
	}
	clearStartTimer() {
		if (this.startTimer === void 0) return;
		clearTimeout(this.startTimer);
		this.startTimer = void 0;
	}
};
/** Locate the current platform's bundled Funnel executable, with one local development override. */
function funnelExecutable(importMetaUrl, environment = process.env) {
	const override = environment.DSH_MOBILE_FUNNEL_SIDECAR;
	if (override !== void 0) {
		if (!isAbsolute(override)) throw new Error("DSH_MOBILE_FUNNEL_SIDECAR must be an absolute path");
		return resolve(override);
	}
	const suffix = process.platform === "win32" ? ".exe" : "";
	const file = `dsh-mobile-funnel-${process.platform}-${process.arch}${suffix}`;
	return resolve(fileURLToPath(new URL(`../bin/${file}`, importMetaUrl)));
}
//#endregion
//#region src/cpolar.ts
const MAX_LOG_BUFFER_BYTES = 65536;
const START_TIMEOUT_MS = 45e3;
const CPOLAR_HOST_SUFFIXES = Object.freeze([
	".cpolar.cn",
	".cpolar.io",
	".cpolar.top",
	".cpolar.com"
]);
const CPOLAR_SUBDOMAIN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/u;
function publicStatus(status) {
	return Object.freeze({
		enabled: status.enabled,
		state: status.state,
		...status.origin === void 0 ? {} : { origin: status.origin },
		...status.errorCode === void 0 ? {} : { errorCode: status.errorCode }
	});
}
function isCpolarHost(hostname) {
	return CPOLAR_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix));
}
/** Extract a validated public HTTPS origin from one cpolar log line. */
function parseCpolarOrigin(line) {
	if (!line.includes("Tunnel established at ")) return void 0;
	const match = /Tunnel established at (https:\/\/[^"\s]+)/u.exec(line);
	if (match === null) return void 0;
	let url;
	try {
		url = new URL(match[1]);
	} catch {
		throw new Error("invalid_cpolar_origin");
	}
	if (url.protocol !== "https:" || url.port !== "" || !isCpolarHost(url.hostname) || url.pathname !== "/" || url.search !== "" || url.hash !== "" || url.username !== "" || url.password !== "") throw new Error("invalid_cpolar_origin");
	return url.origin;
}
async function reserveLoopbackPort() {
	const server = createServer((socket) => {
		socket.destroy();
	});
	await new Promise((resolveListen, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			server.off("error", reject);
			resolveListen();
		});
	});
	const address = server.address();
	if (address === null || typeof address === "string") {
		server.close();
		throw new Error("cpolar_port_reservation_failed");
	}
	let released = false;
	return {
		port: address.port,
		release: async () => {
			if (released) return;
			released = true;
			await new Promise((resolveClose) => {
				server.close(() => resolveClose());
			});
		}
	};
}
function spawnCpolarProcess(executable, args, environment) {
	return spawn(executable, [...args], {
		env: environment,
		shell: false,
		stdio: [
			"pipe",
			"pipe",
			"pipe"
		],
		windowsHide: true
	});
}
function withoutProxyEnvironment(environment) {
	const blocked = /* @__PURE__ */ new Set([
		"HTTP_PROXY",
		"HTTPS_PROXY",
		"ALL_PROXY",
		"NO_PROXY"
	]);
	return Object.fromEntries(Object.entries(environment).filter(([name]) => !blocked.has(name.toUpperCase())));
}
/** Owns an installed cpolar client and a provider-specific DSH remote gateway. */
var CpolarController = class {
	options;
	enabled = false;
	initialized = false;
	disposed = false;
	child;
	gatewayValue;
	reservation;
	generation = 0;
	buffer = "";
	latest = publicStatus({
		enabled: false,
		state: "off"
	});
	queue = Promise.resolve();
	startupTimer;
	constructor(options) {
		this.options = options;
		if (!isAbsolute(options.executable) || !isAbsolute(options.configFile)) throw new Error("cpolar paths must be absolute");
		const { subdomain: rawSubdomain, region: rawRegion, ...resources } = options;
		const subdomain = rawSubdomain?.trim() || void 0;
		const region = rawRegion?.trim() || void 0;
		if (region !== void 0 && !/^[a-z][a-z0-9_]{0,31}$/u.test(region)) throw new Error("cpolar region is invalid");
		if (subdomain !== void 0 && !CPOLAR_SUBDOMAIN_PATTERN.test(subdomain)) throw new Error("cpolar subdomain is invalid");
		this.options = {
			...resources,
			...subdomain === void 0 ? {} : { subdomain },
			...region === void 0 ? {} : { region }
		};
	}
	/** Restore the remembered cpolar switch independently from LAN and Funnel state. */
	async initialize(initialState) {
		const state = initialState ?? await this.options.store.load();
		this.enabled = state.enabled;
		this.initialized = true;
		if (this.enabled) await this.start();
		else this.publish({
			enabled: false,
			state: "off"
		});
	}
	/** Return the active cpolar-backed DSH gateway. */
	gateway() {
		return this.gatewayValue;
	}
	/** Return state safe for the desktop control UI. */
	status() {
		return publicStatus(this.latest);
	}
	/** Enable or disable cpolar without changing LAN or Tailscale state. */
	async setEnabled(enabled) {
		if (!this.initialized || this.disposed) throw new Error("cpolar controller is unavailable");
		await this.enqueue(async () => {
			if (this.enabled === enabled && (enabled === false || this.child !== void 0)) return;
			await this.options.store.save({
				version: 1,
				enabled
			});
			this.enabled = enabled;
			if (!enabled) await this.stop();
			if (enabled) await this.start();
			else this.publish({
				enabled: false,
				state: "off"
			});
		});
		return this.status();
	}
	/** Restart cpolar while retaining its account configuration and DSH device store. */
	async reconnect() {
		if (!this.initialized || this.disposed) throw new Error("cpolar controller is unavailable");
		await this.enqueue(async () => {
			if (!this.enabled) {
				await this.options.store.save({
					version: 1,
					enabled: true
				});
				this.enabled = true;
			}
			await this.stop();
			await this.start();
		});
		return this.status();
	}
	/** Disable cpolar without modifying the user's cpolar account or global tunnels. */
	async reset() {
		if (!this.initialized || this.disposed) throw new Error("cpolar controller is unavailable");
		await this.enqueue(async () => {
			await this.options.store.save({
				version: 1,
				enabled: false
			});
			this.enabled = false;
			await this.stop();
			this.publish({
				enabled: false,
				state: "off"
			});
		});
		return this.status();
	}
	/** Stop owned resources without changing the remembered switch. */
	async close() {
		if (this.disposed) return;
		this.disposed = true;
		await this.enqueue(() => this.stop());
	}
	enqueue(operation) {
		const task = this.queue.then(operation, operation);
		this.queue = task.then(() => void 0, () => void 0);
		return task;
	}
	publish(status) {
		this.latest = publicStatus(status);
		try {
			this.options.onStatus?.(this.status());
		} catch {}
	}
	async start() {
		const generation = ++this.generation;
		let executableEntry;
		try {
			executableEntry = await lstat(this.options.executable);
		} catch {
			this.publish({
				enabled: true,
				state: "unavailable",
				errorCode: "cpolar_component_missing"
			});
			return;
		}
		if (!executableEntry.isFile() || executableEntry.isSymbolicLink()) {
			this.publish({
				enabled: true,
				state: "unavailable",
				errorCode: "cpolar_component_invalid"
			});
			return;
		}
		let configEntry;
		try {
			configEntry = await lstat(this.options.configFile);
		} catch {
			this.publish({
				enabled: true,
				state: "unavailable",
				errorCode: "cpolar_config_missing"
			});
			return;
		}
		if (!configEntry.isFile() || configEntry.isSymbolicLink()) {
			this.publish({
				enabled: true,
				state: "unavailable",
				errorCode: "cpolar_config_invalid"
			});
			return;
		}
		let reservation;
		try {
			reservation = await reserveLoopbackPort();
		} catch {
			this.publish({
				enabled: true,
				state: "error",
				errorCode: "cpolar_port_unavailable"
			});
			return;
		}
		this.reservation = reservation;
		this.buffer = "";
		this.publish({
			enabled: true,
			state: "starting"
		});
		const args = [
			"http",
			`-config=${resolve(this.options.configFile)}`,
			...this.options.subdomain === void 0 ? [] : [`-subdomain=${this.options.subdomain}`],
			...this.options.region === void 0 ? [] : [`-region=${this.options.region}`],
			"-inspect-addr=false",
			"-redirect-https=true",
			"-log=stdout",
			"-log-level=INFO",
			String(reservation.port)
		];
		const child = (this.options.spawnProcess ?? spawnCpolarProcess)(this.options.executable, args, withoutProxyEnvironment(process.env));
		this.child = child;
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk) => {
			this.consume(generation, String(chunk));
		});
		child.stderr.on("data", (chunk) => {
			this.consume(generation, String(chunk));
		});
		child.once("error", () => {
			this.enqueue(() => this.failGeneration(generation, "cpolar_launch_failed"));
		});
		child.once("close", (code) => {
			if (generation !== this.generation || this.child !== child) return;
			this.child = void 0;
			if (this.enabled) this.enqueue(() => this.failGeneration(generation, code === 0 ? "cpolar_stopped" : "cpolar_exited"));
		});
		this.startupTimer = setTimeout(() => {
			this.enqueue(() => this.failGeneration(generation, "cpolar_start_timeout"));
		}, START_TIMEOUT_MS);
		this.startupTimer.unref();
	}
	consume(generation, chunk) {
		if (generation !== this.generation) return;
		this.buffer += chunk;
		if (Buffer.byteLength(this.buffer, "utf8") > MAX_LOG_BUFFER_BYTES && !this.buffer.includes("\n")) {
			this.enqueue(() => this.failGeneration(generation, "cpolar_invalid_output"));
			return;
		}
		while (true) {
			const newline = this.buffer.indexOf("\n");
			if (newline < 0) return;
			const line = this.buffer.slice(0, newline).replace(/\r$/u, "");
			this.buffer = this.buffer.slice(newline + 1);
			let origin;
			try {
				origin = parseCpolarOrigin(line);
			} catch {
				this.enqueue(() => this.failGeneration(generation, "cpolar_invalid_origin"));
				return;
			}
			if (origin !== void 0) this.enqueue(() => this.attachGateway(generation, origin));
		}
	}
	async attachGateway(generation, origin) {
		if (generation !== this.generation || !this.enabled || this.disposed) return;
		const current = this.gatewayValue;
		if (current !== void 0) {
			if (current.address().origin === origin) return;
			await this.rotateGateway(generation, origin, current);
			return;
		}
		const reservation = this.reservation;
		if (reservation === void 0) return;
		this.publish({
			enabled: true,
			state: "connecting",
			origin
		});
		await reservation.release();
		if (this.reservation === reservation) this.reservation = void 0;
		let gateway;
		try {
			gateway = await this.options.createGateway(origin, reservation.port);
		} catch {
			await this.failGeneration(generation, "gateway_start_failed");
			return;
		}
		if (generation !== this.generation || !this.enabled || this.disposed || this.child === void 0) {
			await gateway.close();
			return;
		}
		this.gatewayValue = gateway;
		if (this.startupTimer !== void 0) clearTimeout(this.startupTimer);
		this.startupTimer = void 0;
		this.publish({
			enabled: true,
			state: "ready",
			origin
		});
	}
	/** Replace the gateway authority when cpolar rotates a temporary public origin. */
	async rotateGateway(generation, origin, current) {
		const listenPort = current.address().port;
		if (this.gatewayValue === current) this.gatewayValue = void 0;
		this.publish({
			enabled: true,
			state: "connecting",
			origin
		});
		try {
			await current.close();
		} catch {
			await this.failGeneration(generation, "gateway_start_failed");
			return;
		}
		if (generation !== this.generation || !this.enabled || this.disposed || this.child === void 0) return;
		let replacement;
		try {
			replacement = await this.options.createGateway(origin, listenPort);
		} catch {
			await this.failGeneration(generation, "gateway_start_failed");
			return;
		}
		if (generation !== this.generation || !this.enabled || this.disposed || this.child === void 0) {
			await replacement.close();
			return;
		}
		this.gatewayValue = replacement;
		this.publish({
			enabled: true,
			state: "ready",
			origin
		});
	}
	async failGeneration(generation, code) {
		if (generation !== this.generation) return;
		await this.stopProcessAndGateway();
		if (this.enabled) this.publish({
			enabled: true,
			state: "error",
			errorCode: code
		});
	}
	async stop() {
		++this.generation;
		await this.stopProcessAndGateway();
	}
	async stopProcessAndGateway() {
		if (this.startupTimer !== void 0) clearTimeout(this.startupTimer);
		this.startupTimer = void 0;
		const reservation = this.reservation;
		this.reservation = void 0;
		const child = this.child;
		this.child = void 0;
		const gateway = this.gatewayValue;
		this.gatewayValue = void 0;
		await settleRemoteResources([
			() => reservation?.release(),
			() => child !== void 0 && child.exitCode === null ? terminateRemoteProcess(child) : void 0,
			() => gateway?.close()
		], "cpolar resource cleanup failed");
	}
};
//#endregion
//#region src/caddy-files.ts
/** Refuse link-shaped ancestors within Caddy's owned state root. */
async function assertCaddyParents(root, target) {
	await assertManagedParents(root, target, "caddy");
}
/** Move a Caddy-owned path, preserving bounded Windows retries and ownership checks. */
async function renameCaddyPath(root, source, destination) {
	await renameManagedPath(root, source, destination, "caddy");
}
/** Create a real Caddy directory, securing fresh directories and preserving existing ACLs. */
async function ensureCaddyDirectory(root, directory) {
	await ensureManagedDirectory(root, directory, "caddy");
}
/** Atomically replace one private Caddy configuration file. */
async function writeCaddyPrivateFile(root, file, body) {
	await writeManagedPrivateFile(root, file, body, "caddy");
}
/** Delete only Caddy-owned children; unlink junctions and symlinks themselves. */
async function removeCaddyTree(root, target) {
	await removeManagedTree(root, target, "caddy");
}
//#endregion
//#region src/caddy-component.ts
const CADDY_VERSION = "2.11.7";
const CADDY_DNS_PLUGIN_VERSION = "v0.4.3";
const CADDY_DOWNLOAD_PAGE = "https://github.com/saya-ch/dsh-mobile/releases/tag/caddy-component-2.11.7-tencentcloud-0.4.3-r1";
const CADDY_COMPONENT_RELEASES = Object.freeze({
	"linux-x64": Object.freeze({
		version: CADDY_VERSION,
		dnsPluginVersion: CADDY_DNS_PLUGIN_VERSION,
		platform: "linux",
		arch: "x64",
		executableName: "caddy",
		downloadUrl: "https://github.com/saya-ch/dsh-mobile/releases/download/caddy-component-2.11.7-tencentcloud-0.4.3-r1/caddy-2.11.7-tencentcloud-0.4.3-linux-x64",
		downloadBytes: 81995704,
		executableBytes: 81995704,
		downloadSha256: "13652ef9ea3792ebff772a5b873ade63ed6de1c0a794bb3403a523639b8f57af",
		executableSha256: "13652ef9ea3792ebff772a5b873ade63ed6de1c0a794bb3403a523639b8f57af"
	}),
	"win32-x64": Object.freeze({
		version: CADDY_VERSION,
		dnsPluginVersion: CADDY_DNS_PLUGIN_VERSION,
		platform: "win32",
		arch: "x64",
		executableName: "caddy.exe",
		downloadUrl: "https://github.com/saya-ch/dsh-mobile/releases/download/caddy-component-2.11.7-tencentcloud-0.4.3-r1/caddy-2.11.7-tencentcloud-0.4.3-win32-x64.exe",
		downloadBytes: 82816e3,
		executableBytes: 82816e3,
		downloadSha256: "962f7937a06e1e737513d2d1d4ad75df54ba503d36fa2a458912bd38fbd0094a",
		executableSha256: "962f7937a06e1e737513d2d1d4ad75df54ba503d36fa2a458912bd38fbd0094a"
	})
});
Object.freeze({
	version: CADDY_VERSION,
	dnsPluginVersion: CADDY_DNS_PLUGIN_VERSION
});
function isCaddyDnsProvider(value) {
	return value === "tencentcloud";
}
async function digest(file) {
	return createHash("sha256").update(await readFile(file)).digest("hex");
}
/** Minimal process environment for version/module checks, without ambient API credentials or proxy overrides. */
function caddyInspectionEnvironment(environment = process.env) {
	const result = {};
	for (const name of [
		"SystemRoot",
		"WINDIR",
		"TEMP",
		"TMP",
		"LANG",
		"LC_ALL"
	]) if (environment[name] !== void 0) result[name] = environment[name];
	return result;
}
async function inspect(executable, assertOpen) {
	const options = {
		env: caddyInspectionEnvironment(),
		timeout: 15e3,
		maxBuffer: 262144
	};
	const version = (await execFileText(executable, ["version"], options)).stdout.trim();
	assertOpen();
	return {
		version,
		modules: (await execFileText(executable, ["list-modules", "--versions"], options)).stdout
	};
}
/** Owns only the optional pinned executable; runtime configuration belongs to CaddyConfigStore. */
var CaddyComponentManager = class {
	executable;
	componentRoot;
	componentStorage;
	logRoot;
	stateDirectory;
	stagingRoot;
	artifact;
	fetchArtifact;
	inspectExecutable;
	promote;
	installed = false;
	errorCode;
	queue = Promise.resolve();
	closed = false;
	closing;
	download;
	cleanupPaths = /* @__PURE__ */ new Set();
	constructor(options) {
		if (!isAbsolute(options.stateDirectory)) throw new Error("caddy state directory must be absolute");
		this.stateDirectory = resolve(options.stateDirectory);
		const platform = options.platform ?? process.platform;
		const arch = options.arch ?? process.arch;
		const artifact = options.artifact ?? CADDY_COMPONENT_RELEASES[`${platform}-${arch}`];
		if (artifact !== void 0 && (artifact.platform !== platform || artifact.arch !== arch || !/^https:\/\//u.test(artifact.downloadUrl) || !/^[a-f0-9]{64}$/u.test(artifact.downloadSha256) || !/^[a-f0-9]{64}$/u.test(artifact.executableSha256) || artifact.downloadBytes < 1 || artifact.executableBytes < 1 || !/^[a-z0-9.-]+$/u.test(artifact.executableName))) throw new Error("caddy_artifact_invalid");
		this.artifact = artifact;
		this.componentRoot = join(this.stateDirectory, "components", "caddy");
		this.componentStorage = join(this.componentRoot, artifact?.version ?? "2.11.7");
		this.executable = join(this.componentStorage, artifact?.executableName ?? (platform === "win32" ? "caddy.exe" : "caddy"));
		this.logRoot = join(this.stateDirectory, "caddy", "logs");
		this.stagingRoot = join(this.stateDirectory, "staging", "caddy");
		this.fetchArtifact = options.fetchArtifact ?? ((url, signal) => downloadPinnedArtifact({
			url,
			signal,
			expectedBytes: artifact?.downloadBytes ?? 0,
			errorPrefix: "caddy"
		}));
		this.inspectExecutable = options.inspectExecutable ?? ((executable) => inspect(executable, () => this.assertOpen()));
		this.promote = options.promoteDirectory ?? ((source, destination) => renameCaddyPath(this.stateDirectory, source, destination));
	}
	/** Recheck a pinned executable before launching; no unverified local binary can run. */
	ensureExecutable() {
		return this.enqueue(() => this.checkExecutable());
	}
	async checkExecutable() {
		const artifact = this.artifact;
		if (artifact === void 0) throw new Error("caddy_component_unavailable");
		await assertCaddyParents(this.stateDirectory, this.executable);
		this.assertOpen();
		const entry = await lstat(this.executable);
		if (!entry.isFile() || entry.isSymbolicLink() || entry.size !== artifact.executableBytes || await digest(this.executable) !== artifact.executableSha256) throw new Error("caddy_component_invalid");
		await this.verifyMetadata(this.executable, artifact);
	}
	async initialize() {
		return this.enqueue(async () => {
			this.installed = false;
			this.errorCode = void 0;
			if (this.artifact === void 0) {
				this.errorCode = "caddy_component_unavailable";
				return;
			}
			try {
				await this.checkExecutable();
				this.installed = true;
			} catch (error) {
				this.assertOpen();
				if (error.code !== "ENOENT") this.errorCode = "caddy_component_invalid";
			}
		});
	}
	status() {
		const artifact = this.artifact;
		return Object.freeze({
			supported: artifact !== void 0,
			installed: this.installed,
			version: artifact?.version ?? "2.11.7",
			downloadBytes: artifact?.downloadBytes ?? 0,
			installedBytes: this.installed ? artifact?.executableBytes ?? 0 : 0,
			sourceUrl: artifact?.downloadUrl ?? "https://github.com/saya-ch/dsh-mobile/releases/tag/caddy-component-2.11.7-tencentcloud-0.4.3-r1",
			downloadPage: CADDY_DOWNLOAD_PAGE,
			storagePath: this.componentRoot,
			...this.errorCode === void 0 ? {} : { errorCode: this.errorCode }
		});
	}
	/** Explicit installation verifies bytes and reported modules before preserving-old promotion. */
	install() {
		return this.enqueue(async () => {
			const artifact = this.artifact;
			if (artifact === void 0) throw new Error("caddy_component_unavailable");
			await ensureCaddyDirectory(this.stateDirectory, this.stagingRoot);
			this.assertOpen();
			await ensureCaddyDirectory(this.stateDirectory, this.componentRoot);
			this.assertOpen();
			const staging = await mkdtemp(join(this.stagingRoot, "install-"));
			const candidate = join(this.componentRoot, ".install-" + randomBytes(12).toString("hex"));
			const backup = join(this.componentRoot, ".previous-" + randomBytes(12).toString("hex"));
			let previous = false;
			let promoted = false;
			let failed = false;
			let operationError;
			try {
				this.assertOpen();
				const controller = new AbortController();
				const timeout = setTimeout(() => {
					controller.abort();
				}, 6e5);
				timeout.unref();
				this.download = {
					controller,
					timeout
				};
				let bytes;
				try {
					bytes = await this.fetchArtifact(artifact.downloadUrl, controller.signal);
				} finally {
					clearTimeout(timeout);
					this.download = void 0;
				}
				this.assertOpen();
				controller.signal.throwIfAborted();
				if (bytes.byteLength !== artifact.downloadBytes) throw new Error("caddy_download_size_mismatch");
				if (createHash("sha256").update(bytes).digest("hex") !== artifact.downloadSha256) throw new Error("caddy_download_hash_mismatch");
				await ensureCaddyDirectory(this.stateDirectory, candidate);
				this.assertOpen();
				const executable = join(candidate, artifact.executableName);
				await writeFile(executable, bytes, {
					flag: "wx",
					mode: 448
				});
				await chmod(executable, 448);
				if (bytes.byteLength !== artifact.executableBytes || await digest(executable) !== artifact.executableSha256) throw new Error("caddy_executable_hash_mismatch");
				await this.verifyMetadata(executable, artifact);
				this.assertOpen();
				try {
					const entry = await lstat(this.componentStorage);
					this.assertOpen();
					if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error("caddy_path_invalid");
					await renameCaddyPath(this.stateDirectory, this.componentStorage, backup);
					previous = true;
				} catch (error) {
					if (error.code !== "ENOENT") throw error;
				}
				try {
					this.assertOpen();
					await this.promote(candidate, this.componentStorage);
					promoted = true;
				} catch (error) {
					if (previous) try {
						await renameCaddyPath(this.stateDirectory, backup, this.componentStorage);
						previous = false;
					} catch (rollbackError) {
						this.installed = false;
						this.errorCode = "caddy_component_invalid";
						throw new AggregateError([error, rollbackError], "caddy_component_rollback_failed", { cause: error });
					}
					throw error;
				}
				this.installed = true;
				this.errorCode = void 0;
			} catch (error) {
				failed = true;
				operationError = error;
				throw error;
			} finally {
				const cleanupErrors = [];
				for (const path of [
					staging,
					candidate,
					...previous && promoted ? [backup] : []
				]) {
					this.cleanupPaths.add(path);
					try {
						await removeCaddyTree(this.stateDirectory, path);
						this.cleanupPaths.delete(path);
					} catch (error) {
						cleanupErrors.push(error);
					}
				}
				if (cleanupErrors.length > 0) {
					if (!failed && cleanupErrors.length === 1) throw cleanupErrors[0];
					throw new AggregateError([...failed ? [operationError] : [], ...cleanupErrors], "caddy_component_cleanup_failed", failed ? { cause: operationError } : void 0);
				}
			}
		}).then(() => this.status());
	}
	/** Remove optional component files; callers stop the controller and purge runtime configuration separately. */
	purge() {
		return this.enqueue(async () => {
			await removeCaddyTree(this.stateDirectory, this.componentRoot);
			await removeCaddyTree(this.stateDirectory, this.stagingRoot);
			this.installed = false;
			this.errorCode = this.artifact === void 0 ? "caddy_component_unavailable" : void 0;
		}).then(() => this.status());
	}
	/**
	* Permanently stop admission and abort downloads, then await admitted work and cleanup.
	* An already started promotion/purge settles normally; cancellation does not undo committed bytes.
	* A downloader that ignores abort remains owned until its promise settles. Failed temporary cleanup
	* is retried here; a failed close can be called again without reopening admission or deleting recovery backups.
	*/
	close() {
		if (this.closing !== void 0) return this.closing;
		this.closed = true;
		if (this.download !== void 0) {
			clearTimeout(this.download.timeout);
			this.download.controller.abort(/* @__PURE__ */ new Error("caddy_component_closed"));
		}
		const task = this.queue.then(async () => {
			const errors = [];
			for (const path of this.cleanupPaths) try {
				await removeCaddyTree(this.stateDirectory, path);
				this.cleanupPaths.delete(path);
			} catch (error) {
				errors.push(error);
			}
			if (errors.length === 1) throw errors[0];
			if (errors.length > 1) throw new AggregateError(errors, "caddy_component_cleanup_failed");
		});
		this.closing = task;
		task.catch(() => {
			if (this.closing === task) this.closing = void 0;
		});
		return task;
	}
	async verifyMetadata(executable, artifact) {
		this.assertOpen();
		const info = await this.inspectExecutable(executable);
		this.assertOpen();
		if (!info.version.startsWith("v" + artifact.version + " ")) throw new Error("caddy_executable_version_mismatch");
		const nonstandard = info.modules.split(/\r?\n/u).filter((line) => line.startsWith("dns.providers."));
		if (nonstandard.length !== 1 || nonstandard[0] !== "dns.providers.tencentcloud " + artifact.dnsPluginVersion || !info.modules.includes("Non-standard modules: 1")) throw new Error("caddy_executable_modules_mismatch");
	}
	assertOpen() {
		if (this.closed) throw new Error("caddy_component_closed");
	}
	enqueue(operation) {
		if (this.closed) return Promise.reject(/* @__PURE__ */ new Error("caddy_component_closed"));
		const task = this.queue.then(() => {
			this.assertOpen();
			return operation();
		});
		this.queue = task.then(() => void 0, () => void 0);
		return task;
	}
};
const MAX_CONFIG_BYTES = 16384;
/** Inject only the DNS credentials needed by the managed child. */
function caddyCredentialEnvironment(provider, credentials) {
	if (!isCaddyDnsProvider(provider)) throw new Error("caddy_dns_provider_invalid");
	return {
		TENCENTCLOUD_SECRET_ID: credentials.secretId,
		TENCENTCLOUD_SECRET_KEY: credentials.secretKey
	};
}
/** Validate saved or administrative settings, including ports reserved by DSH. */
function parseCaddySettings(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("caddy_settings_invalid");
	const record = value;
	if (Reflect.ownKeys(record).some((key) => ![
		"version",
		"publicOrigin",
		"dnsProvider",
		"listenPort"
	].includes(String(key))) || record.version !== void 0 && record.version !== 1) throw new Error("caddy_settings_invalid");
	if (!isCaddyDnsProvider(record.dnsProvider)) throw new Error("caddy_dns_provider_invalid");
	const listenPort = record.listenPort ?? 8443;
	if (!Number.isSafeInteger(listenPort) || Number(listenPort) < 1024 || Number(listenPort) > 65535) throw new Error("caddy_listen_port_invalid");
	if ([
		3444,
		6666,
		3080
	].includes(Number(listenPort))) throw new Error("caddy_listen_port_reserved");
	const publicOrigin = validateOriginPublicOrigin(record.publicOrigin);
	if (isIP(new URL(publicOrigin).hostname) !== 0) throw new Error("caddy_domain_required");
	return Object.freeze({
		version: 1,
		publicOrigin,
		dnsProvider: record.dnsProvider,
		listenPort: Number(listenPort)
	});
}
function parseCredentials(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("caddy_credentials_invalid");
	const record = value;
	if (Reflect.ownKeys(record).some((key) => key !== "secretId" && key !== "secretKey")) throw new Error("caddy_credentials_invalid");
	const { secretId, secretKey } = record;
	if (typeof secretId !== "string" || typeof secretKey !== "string" || secretId.length === 0 || secretKey.length === 0 || secretId.length > 512 || secretKey.length > 512 || /[\s\u0000-\u001f\u007f]/u.test(secretId + secretKey)) throw new Error("caddy_credentials_invalid");
	return Object.freeze({
		secretId,
		secretKey
	});
}
/** Render a single TLS site, with no admin API, config autosave, or embedded DNS secrets. */
function renderCaddyfile(settings, stateDirectory, backendPort = 3444) {
	const validated = parseCaddySettings(settings);
	if (!Number.isSafeInteger(backendPort) || backendPort < 1 || backendPort > 65535) throw new Error("caddy_backend_port_invalid");
	const root = resolve(stateDirectory, "caddy");
	const dataDirectory = join(root, "data").replaceAll("\\", "/");
	const hostname = new URL(validated.publicOrigin).hostname;
	return [
		"{",
		"	admin off",
		"	persist_config off",
		"	auto_https disable_redirects",
		`\tstorage file_system ${JSON.stringify(dataDirectory)}`,
		"	log {",
		"		output discard",
		"	}",
		"}",
		"",
		`https://${hostname}:${String(validated.listenPort)} {`,
		"	tls {",
		"		dns tencentcloud {",
		"			secret_id {env.TENCENTCLOUD_SECRET_ID}",
		"			secret_key {env.TENCENTCLOUD_SECRET_KEY}",
		"		}",
		"	}",
		`\treverse_proxy 127.0.0.1:${String(backendPort)} {`,
		"		header_up Host {http.request.hostport}",
		"		transport http {",
		"			keepalive off",
		"			dial_timeout 5s",
		"		}",
		"	}",
		"}",
		""
	].join("\n");
}
/** Owns one atomic configuration record and every Caddy-created private file. */
var CaddyConfigStore = class {
	stateDirectory;
	rootDirectory;
	settingsFile;
	envFile;
	caddyfile;
	dataDirectory;
	configDirectory;
	logsDirectory;
	settingsValue;
	credentialsValue;
	errorCodeValue;
	queue = Promise.resolve();
	constructor(stateDirectory) {
		this.stateDirectory = stateDirectory;
		if (!isAbsolute(stateDirectory)) throw new Error("caddy config state directory must be absolute");
		this.rootDirectory = resolve(stateDirectory, "caddy");
		this.settingsFile = join(this.rootDirectory, "config.json");
		this.envFile = this.settingsFile;
		this.caddyfile = join(this.rootDirectory, "Caddyfile");
		this.dataDirectory = join(this.rootDirectory, "data");
		this.configDirectory = join(this.rootDirectory, "xdg-config");
		this.logsDirectory = join(this.rootDirectory, "logs");
	}
	settings() {
		return this.settingsValue;
	}
	credentials() {
		return this.credentialsValue;
	}
	errorCode() {
		return this.errorCodeValue;
	}
	status() {
		const settings = this.settingsValue;
		return Object.freeze({
			configured: settings !== void 0 && this.credentialsValue !== void 0,
			credentialsConfigured: this.credentialsValue !== void 0,
			storagePath: this.rootDirectory,
			...settings === void 0 ? {} : {
				publicOrigin: settings.publicOrigin,
				listenPort: settings.listenPort,
				dnsProvider: settings.dnsProvider
			},
			...this.errorCodeValue === void 0 ? {} : { errorCode: this.errorCodeValue }
		});
	}
	async initialize() {
		await this.enqueue(async () => {
			this.settingsValue = void 0;
			this.credentialsValue = void 0;
			this.errorCodeValue = void 0;
			await assertCaddyParents(this.stateDirectory, this.settingsFile);
			let entry;
			try {
				entry = await lstat(this.settingsFile);
			} catch (error) {
				if (error.code === "ENOENT") return;
				throw error;
			}
			if (!entry.isFile() || entry.isSymbolicLink() || entry.size > MAX_CONFIG_BYTES) {
				this.errorCodeValue = "caddy_config_invalid";
				return;
			}
			await restrictPrivateFile(this.settingsFile);
			try {
				const record = JSON.parse(await readFile(this.settingsFile, "utf8"));
				if (typeof record !== "object" || record === null || Array.isArray(record)) throw new Error("invalid");
				const values = record;
				if (Reflect.ownKeys(values).some((key) => key !== "settings" && key !== "credentials")) throw new Error("invalid");
				const settings = parseCaddySettings(values.settings);
				const credentials = parseCredentials(values.credentials);
				this.settingsValue = settings;
				this.credentialsValue = credentials;
			} catch {
				this.errorCodeValue = "caddy_config_invalid";
			}
		});
	}
	/** Atomically save validated settings and credentials; omitted or both-blank secrets retain saved ones. */
	configure(value, credentialInput) {
		return this.enqueue(async () => {
			const settings = parseCaddySettings(value);
			const blank = typeof credentialInput === "object" && credentialInput !== null && !Array.isArray(credentialInput) && credentialInput.secretId === "" && credentialInput.secretKey === "" && Reflect.ownKeys(credentialInput).every((key) => key === "secretId" || key === "secretKey");
			const credentials = credentialInput === void 0 || blank ? this.credentialsValue : parseCredentials(credentialInput);
			if (credentials === void 0) throw new Error("caddy_credentials_missing");
			await writeCaddyPrivateFile(this.stateDirectory, this.settingsFile, JSON.stringify({
				settings,
				credentials
			}) + "\n");
			this.settingsValue = settings;
			this.credentialsValue = credentials;
			this.errorCodeValue = void 0;
		});
	}
	/** Write derived runtime files after authoritative settings are available. */
	prepareCaddyfile(backendPort) {
		return this.enqueue(async () => {
			const settings = this.settingsValue;
			if (settings === void 0 || this.credentialsValue === void 0) throw new Error("caddy_config_missing");
			for (const directory of [
				this.dataDirectory,
				this.configDirectory,
				this.logsDirectory
			]) await ensureCaddyDirectory(this.stateDirectory, directory);
			await writeCaddyPrivateFile(this.stateDirectory, this.caddyfile, renderCaddyfile(settings, this.stateDirectory, backendPort));
		});
	}
	/** Remove credentials, certificates, private keys, configuration, logs, and runtime cache. */
	purge() {
		return this.enqueue(async () => {
			await removeCaddyTree(this.stateDirectory, this.rootDirectory);
			this.settingsValue = void 0;
			this.credentialsValue = void 0;
			this.errorCodeValue = void 0;
		});
	}
	enqueue(operation) {
		const task = this.queue.then(operation, operation);
		this.queue = task.then(() => void 0, () => void 0);
		return task;
	}
};
//#endregion
//#region src/caddy.ts
/** Private directories override Caddy's platform defaults; ambient API keys and admin/proxy overrides are omitted. */
function caddyProcessEnvironment(config, settings, environment = process.env) {
	const credentials = config.credentials();
	if (credentials === void 0) throw new Error("caddy_credentials_missing");
	return {
		...caddyInspectionEnvironment(environment),
		...caddyCredentialEnvironment(settings.dnsProvider, credentials),
		HOME: config.rootDirectory,
		USERPROFILE: config.rootDirectory,
		APPDATA: config.configDirectory,
		LOCALAPPDATA: config.dataDirectory,
		XDG_DATA_HOME: config.dataDirectory,
		XDG_CONFIG_HOME: config.configDirectory
	};
}
function spawnCaddy(executable, args, environment) {
	return spawn(executable, [...args], {
		env: environment,
		shell: false,
		stdio: [
			"pipe",
			"pipe",
			"pipe"
		],
		windowsHide: true
	});
}
async function validate(executable, caddyfile, environment, signal) {
	try {
		await execFileText(executable, [
			"adapt",
			"--config",
			caddyfile,
			"--adapter",
			"caddyfile"
		], {
			env: environment,
			signal,
			timeout: 15e3,
			maxBuffer: 262144
		});
	} catch {
		throw new Error("caddy_config_validation_failed");
	}
}
/** Owns Caddy and a loopback Gateway until both have stopped; ready requires verified public TLS and instance identity. */
var CaddyController = class {
	options;
	enabled = false;
	initialized = false;
	disposed = false;
	child;
	gatewayValue;
	generation = 0;
	startupAbort;
	latest = Object.freeze({
		enabled: false,
		state: "off"
	});
	queue = Promise.resolve();
	closeTask;
	constructor(options) {
		this.options = options;
	}
	initialize() {
		return this.enqueue(async () => {
			if (this.initialized) return;
			if (this.disposed) throw new Error("caddy_controller_unavailable");
			this.enabled = (await this.options.store.load()).enabled;
			this.initialized = true;
			if (this.enabled) await this.start();
		});
	}
	gateway() {
		return this.latest.state === "ready" ? this.gatewayValue : void 0;
	}
	status() {
		return this.latest;
	}
	/** Cancel a readiness attempt before its owning coordinator waits for queued teardown. */
	cancelPendingStart() {
		this.startupAbort?.abort();
	}
	setEnabled(enabled) {
		if (!enabled) this.startupAbort?.abort();
		return this.enqueue(async () => {
			this.assertAvailable();
			if (this.enabled === enabled && (!enabled || this.latest.state === "ready")) return;
			if (!enabled) await this.stop();
			await this.options.store.save({
				version: 1,
				enabled
			});
			this.enabled = enabled;
			if (enabled) await this.start();
			else this.publish({
				enabled: false,
				state: "off"
			});
		}).then(() => this.status());
	}
	reconnect() {
		this.startupAbort?.abort();
		return this.enqueue(async () => {
			this.assertAvailable();
			await this.stop();
			await this.options.store.save({
				version: 1,
				enabled: true
			});
			this.enabled = true;
			await this.start();
		}).then(() => this.status());
	}
	reset() {
		return this.setEnabled(false);
	}
	close() {
		this.disposed = true;
		this.startupAbort?.abort();
		this.closeTask ??= this.enqueue(async () => {
			await this.stop();
			this.publish({
				enabled: this.enabled,
				state: "off"
			});
		}).catch((error) => {
			this.closeTask = void 0;
			throw error;
		});
		return this.closeTask;
	}
	assertAvailable() {
		if (!this.initialized || this.disposed) throw new Error("caddy_controller_unavailable");
	}
	enqueue(operation) {
		const task = this.queue.then(operation, operation);
		this.queue = task.then(() => void 0, () => void 0);
		return task;
	}
	publish(status) {
		this.latest = Object.freeze(status);
		try {
			this.options.onStatus?.(this.latest);
		} catch {}
	}
	async start() {
		if (this.child !== void 0 || this.gatewayValue !== void 0) await this.stop();
		const generation = ++this.generation;
		const startup = new AbortController();
		this.startupAbort = startup;
		const settings = this.options.config.settings();
		if (settings === void 0 || this.options.config.credentials() === void 0) {
			this.publish({
				enabled: true,
				state: "unavailable",
				errorCode: "caddy_config_missing"
			});
			this.startupAbort = void 0;
			return;
		}
		if (!this.options.component.status().supported) {
			this.publish({
				enabled: true,
				state: "unavailable",
				errorCode: "caddy_component_unavailable"
			});
			this.startupAbort = void 0;
			return;
		}
		this.publish({
			enabled: true,
			state: "starting",
			origin: settings.publicOrigin
		});
		let childFailure;
		const deadline = setTimeout(() => {
			startup.abort();
		}, this.options.startupTimeoutMs ?? 12e4);
		deadline.unref();
		try {
			await this.options.component.ensureExecutable();
			if (startup.signal.aborted || this.disposed) throw new Error("caddy_start_cancelled");
			const gateway = await this.options.createGateway(settings);
			this.gatewayValue = gateway;
			if (startup.signal.aborted || this.disposed) throw new Error("caddy_start_cancelled");
			await this.options.config.prepareCaddyfile(gateway.address().port);
			const environment = caddyProcessEnvironment(this.options.config, settings);
			await (this.options.validateConfig ?? validate)(this.options.component.executable, this.options.config.caddyfile, environment, startup.signal);
			if (startup.signal.aborted || this.disposed) throw new Error("caddy_start_cancelled");
			const child = (this.options.spawnProcess ?? spawnCaddy)(this.options.component.executable, [
				"run",
				"--config",
				this.options.config.caddyfile,
				"--adapter",
				"caddyfile"
			], environment);
			const ownedChild = {
				process: child,
				closed: false
			};
			this.child = ownedChild;
			child.once("close", () => {
				ownedChild.closed = true;
			});
			child.stdout.resume();
			child.stderr.resume();
			child.stdin.end();
			const failed = (code) => {
				if (generation !== this.generation || this.child !== ownedChild) return;
				childFailure = code;
				startup.abort();
				if (this.latest.state === "ready") this.enqueue(async () => {
					if (generation !== this.generation) return;
					await this.stop();
					if (this.enabled && !this.disposed) this.publish({
						enabled: true,
						state: "error",
						errorCode: code
					});
				}).catch(() => {
					this.publish({
						enabled: this.enabled,
						state: "error",
						errorCode: "caddy_cleanup_failed"
					});
				});
			};
			child.once("error", () => {
				failed("caddy_launch_failed");
			});
			child.once("close", () => {
				failed("caddy_exited");
			});
			const probe = this.options.probeDiscovery ?? ((origin, expected, signal) => defaultProbeDiscovery({ origin }, expected, signal));
			while (true) {
				if (startup.signal.aborted || this.disposed) throw new Error(childFailure ?? "caddy_start_timeout");
				let ready = false;
				try {
					ready = await probe(settings.publicOrigin, this.options.instanceId, startup.signal);
				} catch (error) {
					if (error instanceof Error && (error.message === "frp_discovery_mismatch" || error.message === "frp_discovery_invalid")) throw new Error("caddy_public_identity_invalid");
				}
				if (startup.signal.aborted || this.disposed || generation !== this.generation) throw new Error(childFailure ?? "caddy_start_timeout");
				if (ready) break;
				await this.waitForProbe(startup.signal);
			}
			this.publish({
				enabled: true,
				state: "ready",
				origin: settings.publicOrigin,
				backendOrigin: "http://127.0.0.1:" + String(gateway.address().port)
			});
		} catch (error) {
			++this.generation;
			await this.stopResources();
			if (!this.disposed) this.publish({
				enabled: this.enabled,
				state: "error",
				errorCode: childFailure ?? (error instanceof Error && error.message.startsWith("caddy_") ? error.message : error.code === "EADDRINUSE" ? "caddy_backend_port_in_use" : "caddy_start_failed")
			});
		} finally {
			clearTimeout(deadline);
			if (this.startupAbort === startup) this.startupAbort = void 0;
		}
	}
	waitForProbe(signal) {
		if (signal.aborted) return Promise.resolve();
		return new Promise((resolve) => {
			const done = () => {
				clearTimeout(timer);
				signal.removeEventListener("abort", done);
				resolve();
			};
			const timer = setTimeout(done, this.options.probeIntervalMs ?? 1e3);
			timer.unref();
			signal.addEventListener("abort", done, { once: true });
		});
	}
	async stop() {
		++this.generation;
		this.startupAbort?.abort();
		await this.stopResources();
	}
	waitForChildClose(child) {
		if (child.closed) return Promise.resolve();
		return new Promise((resolve, reject) => {
			const finish = (error) => {
				clearTimeout(timer);
				child.process.removeListener("close", closed);
				if (error === void 0) resolve();
				else reject(error);
			};
			const closed = () => {
				finish();
			};
			const timer = setTimeout(() => {
				finish(/* @__PURE__ */ new Error("caddy_process_close_timeout"));
			}, 1500);
			timer.unref();
			child.process.once("close", closed);
		});
	}
	async stopResources() {
		const child = this.child;
		const gateway = this.gatewayValue;
		try {
			await settleRemoteResources([async () => {
				if (child !== void 0) {
					await (this.options.terminateProcess ?? terminateRemoteProcess)(child.process);
					await this.waitForChildClose(child);
					if (this.child === child) this.child = void 0;
				}
			}, async () => {
				if (gateway !== void 0) {
					await gateway.close();
					if (this.gatewayValue === gateway) this.gatewayValue = void 0;
				}
			}], "caddy cleanup failed");
		} catch (error) {
			this.publish({
				enabled: this.enabled,
				state: "error",
				errorCode: "caddy_cleanup_failed"
			});
			throw error;
		}
	}
};
//#endregion
//#region src/managed-origin.ts
/** Children never independently restore a durable enabled switch. */
function createVolatileRemoteControlStore() {
	let value = {
		version: 1,
		enabled: false
	};
	return {
		load: async () => value,
		save: async (state) => {
			value = Object.freeze({ ...state });
		}
	};
}
function parseMode(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("origin_mode_invalid");
	const record = value;
	if (record.version !== 1 || record.mode !== "external" && record.mode !== "managed" || Reflect.ownKeys(record).some((key) => key !== "version" && key !== "mode")) throw new Error("origin_mode_invalid");
	return Object.freeze({
		version: 1,
		mode: record.mode
	});
}
/** Persist only origin's upstream mode, defaulting to the existing external-proxy behavior. */
var JsonOriginModeStore = class {
	file;
	constructor(file) {
		this.file = file;
		if (!isAbsolute(file)) throw new Error("origin mode file must be absolute");
	}
	async load() {
		await assertCaddyParents(dirname(this.file), this.file);
		let entry;
		try {
			entry = await lstat(this.file);
		} catch (error) {
			if (error.code === "ENOENT") return {
				version: 1,
				mode: "external"
			};
			throw error;
		}
		if (!entry.isFile() || entry.isSymbolicLink() || entry.size > 1024) throw new Error("origin_mode_invalid");
		await restrictPrivateFile(this.file);
		return parseMode(JSON.parse(await readFile(this.file, "utf8")));
	}
	async save(value) {
		await writeCaddyPrivateFile(dirname(this.file), this.file, JSON.stringify(parseMode(value)) + "\n");
	}
};
/** One origin-provider owner selects exactly one upstream; external settings and shared device records remain untouched. */
var ManagedOriginController = class {
	options;
	selected = "external";
	enabled = false;
	initialized = false;
	disposed = false;
	queue = Promise.resolve();
	closeTask;
	constructor(options) {
		this.options = options;
	}
	mode() {
		return this.selected;
	}
	status() {
		return Object.freeze({
			...this.controller().status(),
			enabled: this.enabled,
			mode: this.selected
		});
	}
	gateway() {
		return this.enabled ? this.controller().gateway() : void 0;
	}
	initialize(initialState) {
		return this.enqueue(async () => {
			if (this.initialized) return;
			if (this.disposed) throw new Error("origin_controller_unavailable");
			this.selected = (await this.options.modeStore.load()).mode;
			this.enabled = (initialState ?? await this.options.store.load()).enabled;
			await this.options.external.initialize();
			await this.options.managed.initialize();
			await this.options.external.setEnabled(false);
			await this.options.managed.setEnabled(false);
			this.initialized = true;
			if (this.enabled && !this.disposed) await this.controller().setEnabled(true);
		});
	}
	selectMode(mode) {
		if (mode !== this.selected) this.options.managed.cancelPendingStart?.();
		return this.enqueue(async () => {
			this.assertAvailable();
			if (mode !== "external" && mode !== "managed") throw new Error("origin_mode_invalid");
			if (mode === this.selected) return;
			const previous = this.controller();
			await previous.setEnabled(false);
			try {
				await this.options.modeStore.save({
					version: 1,
					mode
				});
			} catch (error) {
				if (this.enabled && !this.disposed) await previous.setEnabled(true);
				throw error;
			}
			this.selected = mode;
			if (this.enabled && !this.disposed) try {
				await this.controller().setEnabled(true);
			} catch (error) {
				await this.stopBoth();
				throw error;
			}
		}).then(() => this.status());
	}
	setEnabled(enabled) {
		if (!enabled) this.options.managed.cancelPendingStart?.();
		return this.enqueue(async () => {
			this.assertAvailable();
			await this.options.store.save({
				version: 1,
				enabled
			});
			if (!enabled) await this.stopBoth();
			this.enabled = enabled;
			if (enabled && !this.disposed) try {
				await this.controller().setEnabled(true);
			} catch (error) {
				await this.stopBoth();
				throw error;
			}
		}).then(() => this.status());
	}
	reconnect() {
		this.options.managed.cancelPendingStart?.();
		return this.enqueue(async () => {
			this.assertAvailable();
			await this.options.store.save({
				version: 1,
				enabled: true
			});
			await this.stopBoth();
			this.enabled = true;
			if (!this.disposed) try {
				await this.controller().reconnect();
			} catch (error) {
				await this.stopBoth();
				throw error;
			}
		}).then(() => this.status());
	}
	reset() {
		return this.setEnabled(false);
	}
	close() {
		this.disposed = true;
		this.closeTask ??= settleRemoteResources([() => this.options.external.close(), () => this.options.managed.close()]).then(() => this.queue).catch((error) => {
			this.closeTask = void 0;
			throw error;
		});
		return this.closeTask;
	}
	controller() {
		return this.options[this.selected];
	}
	assertAvailable() {
		if (!this.initialized || this.disposed) throw new Error("origin_controller_unavailable");
	}
	stopBoth() {
		return settleRemoteResources([async () => {
			await this.options.external.setEnabled(false);
		}, async () => {
			await this.options.managed.setEnabled(false);
		}]);
	}
	enqueue(operation) {
		const task = this.queue.then(operation, operation);
		this.queue = task.then(() => void 0, () => void 0);
		return task;
	}
};
//#endregion
//#region src/release-update.ts
const PACKAGE_NAME = "dsh-yuyuan-m";
const NPM_LATEST_URL = "https://registry.npmjs.org/dsh-yuyuan-m/latest";
const ANDROID_RELEASE_DESCRIPTOR_URL = "https://raw.githubusercontent.com/saya-ch/dsh-mobile/main/apps/mobile/release.json";
const GITHUB_RELEASE_API = "https://api.github.com/repos/saya-ch/dsh-mobile/releases/tags/";
const GITHUB_RELEASES_URL = "https://github.com/saya-ch/dsh-mobile/releases";
const RELEASE_NOTES_MAX_CHARS = 4e3;
const STATUS_CACHE_MS = 6e5;
const REQUEST_TIMEOUT_MS = 8e3;
const UPDATE_TIMEOUT_MS = 12e4;
const UPDATE_TERMINATION_GRACE_MS = 1500;
const bundledAndroidRelease = createRequire(import.meta.url)("../apps/mobile/release.json");
const NUMERIC_VERSION_IDENTIFIER = "(?:0|[1-9]\\d*)";
const WILDCARD_VERSION_IDENTIFIER = "(?:[xX*])";
const RANGE_VERSION = `(?:${`${NUMERIC_VERSION_IDENTIFIER}\\.${NUMERIC_VERSION_IDENTIFIER}\\.${NUMERIC_VERSION_IDENTIFIER}(?:-[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?`}|${`(?:${WILDCARD_VERSION_IDENTIFIER}|${NUMERIC_VERSION_IDENTIFIER}(?:\\.(?:${WILDCARD_VERSION_IDENTIFIER}|${NUMERIC_VERSION_IDENTIFIER}(?:\\.(?:${WILDCARD_VERSION_IDENTIFIER}|${NUMERIC_VERSION_IDENTIFIER}))?))?)`})`;
const COMPARATOR = new RegExp(`^(?:<=|>=|<|>|=|~|\\^)?${RANGE_VERSION}$`, "u");
const HYPHEN_RANGE = new RegExp(`^${RANGE_VERSION} +[-] +${RANGE_VERSION}$`, "u");
const DIST_TAG = /^[A-Za-z][A-Za-z0-9._-]{0,127}$/u;
function parseSemver(value) {
	const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u.exec(value);
	if (match === null) return void 0;
	const core = [
		Number(match[1]),
		Number(match[2]),
		Number(match[3])
	];
	if (core.some((part) => !Number.isSafeInteger(part))) return void 0;
	const prerelease = match[4] === void 0 ? [] : match[4].split(".").map((part) => /^\d+$/u.test(part) ? Number(part) : part);
	if (prerelease.some((part) => typeof part === "number" && !Number.isSafeInteger(part))) return void 0;
	return Object.freeze({
		core,
		prerelease: Object.freeze(prerelease)
	});
}
/** Compare two strict SemVer strings, including prerelease precedence. */
function comparePluginVersions(left, right) {
	const a = parseSemver(left);
	const b = parseSemver(right);
	if (a === void 0 || b === void 0) return void 0;
	for (let index = 0; index < a.core.length; index += 1) {
		const difference = a.core[index] - b.core[index];
		if (difference !== 0) return Math.sign(difference);
	}
	if (a.prerelease.length === 0 || b.prerelease.length === 0) return a.prerelease.length === b.prerelease.length ? 0 : a.prerelease.length === 0 ? 1 : -1;
	const length = Math.max(a.prerelease.length, b.prerelease.length);
	for (let index = 0; index < length; index += 1) {
		const leftPart = a.prerelease[index];
		const rightPart = b.prerelease[index];
		if (leftPart === void 0 || rightPart === void 0) return leftPart === void 0 ? -1 : 1;
		if (leftPart === rightPart) continue;
		if (typeof leftPart === "number" && typeof rightPart === "number") return Math.sign(leftPart - rightPart);
		if (typeof leftPart === "number") return -1;
		if (typeof rightPart === "number") return 1;
		return leftPart < rightPart ? -1 : 1;
	}
	return 0;
}
function isComparatorSet(value) {
	if (HYPHEN_RANGE.test(value)) return true;
	const comparators = value.replace(/(<=|>=|<|>|=|~|\^) +/gu, "$1").split(/ +/u);
	return comparators.length > 0 && comparators.every((comparator) => COMPARATOR.test(comparator));
}
function isNpmVersionRange(value) {
	if (!/^[0-9xX*<>=~^|.+\- ]+$/u.test(value)) return false;
	const alternatives = value.split(/ *\|\| */u);
	return alternatives.length > 0 && alternatives.every((alternative) => alternative !== "" && isComparatorSet(alternative));
}
/** Return whether pnpm may safely replace this profile dependency from an npm version, range, or tag. */
function isRegistryPluginSpec(value) {
	if (typeof value !== "string" || value.trim() !== value || value === "" || /[\u0000-\u001f\u007f]/u.test(value)) return false;
	if (/\.(?:tgz|tar(?:\.gz)?)$/iu.test(value)) return false;
	return parseSemver(value) !== void 0 || isNpmVersionRange(value) || DIST_TAG.test(value);
}
/** Resolve the DSH profile named by the current launcher arguments. */
function launchedProfileName(argv) {
	for (let index = 0; index < argv.length; index += 1) {
		if (argv[index] === "--profile") {
			const candidate = argv[index + 1];
			if (candidate !== void 0 && /^[\w.-]+$/u.test(candidate)) return candidate;
		}
		const match = /^--profile=([\w.-]+)$/u.exec(argv[index] ?? "");
		if (match?.[1] !== void 0) return match[1];
	}
	return "web";
}
/** Resolve the launcher-owned Desktop profile, or the CLI profile outside Desktop. */
function releaseProfileDirectory(ctx, dshHome, argv) {
	const desktopProfiles = ctx.get("desktopProfiles");
	const desktopDirectory = desktopProfiles?.current?.dir;
	if (typeof desktopDirectory === "string" && isAbsolute(desktopDirectory)) return desktopDirectory;
	if (desktopProfiles !== void 0 || ctx.get("desktopRuntime") !== void 0) return void 0;
	return join(dshHome, "profiles", launchedProfileName(argv));
}
async function profileDependencySpec(profileDirectory) {
	try {
		const value = JSON.parse(await readFile(join(profileDirectory, "package.json"), "utf8")).dependencies?.[PACKAGE_NAME];
		return typeof value === "string" ? value : void 0;
	} catch {
		return;
	}
}
async function fetchNpmVersion(fetcher) {
	const response = await fetcher(NPM_LATEST_URL, {
		headers: {
			accept: "application/json",
			"user-agent": "dsh-mobile-release-check"
		},
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
	});
	if (!response.ok) return void 0;
	const payload = await response.json();
	return typeof payload.version === "string" && parseSemver(payload.version) !== void 0 ? payload.version : void 0;
}
function androidRelease(version, tag) {
	if (typeof version !== "string" || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.test(version) || parseSemver(version) === void 0 || tag !== `v${version}` && tag !== `android-v${version}`) return void 0;
	return Object.freeze({
		version,
		downloadUrl: `https://github.com/saya-ch/dsh-mobile/releases/download/${tag}/dsh-mobile-android-v${version}.apk`
	});
}
function androidReleaseDescriptor(payload) {
	if (typeof payload !== "object" || payload === null) return void 0;
	const fields = payload;
	return Number.isSafeInteger(fields.versionCode) && Number(fields.versionCode) > 0 ? androidRelease(fields.version, fields.releaseTag) : void 0;
}
async function fetchAndroidRelease(fetcher) {
	const fallback = androidReleaseDescriptor(bundledAndroidRelease);
	try {
		const response = await fetcher(ANDROID_RELEASE_DESCRIPTOR_URL, {
			redirect: "error",
			headers: {
				accept: "application/json",
				"user-agent": "dsh-mobile-release-check"
			},
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
		});
		if (response.ok) {
			const release = androidReleaseDescriptor(await response.json());
			if (release !== void 0) return fallback !== void 0 && comparePluginVersions(release.version, fallback.version) === -1 ? fallback : release;
		}
	} catch {}
	return fallback;
}
/** Best-effort body of the selected npm version's GitHub release, trimmed to a bounded size. */
async function fetchReleaseNotes(fetcher, version) {
	const response = await fetcher(`${GITHUB_RELEASE_API}${encodeURIComponent(`v${version}`)}`, {
		headers: {
			accept: "application/vnd.github+json",
			"user-agent": "dsh-mobile-release-check"
		},
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
	});
	if (!response.ok) return void 0;
	const payload = await response.json();
	if (typeof payload.body !== "string") return void 0;
	const notes = payload.body.trim();
	return notes === "" ? void 0 : notes.slice(0, RELEASE_NOTES_MAX_CHARS);
}
async function readProfileInstalledVersion(profileDirectory) {
	try {
		const manifestPath = createRequire(join(profileDirectory, "package.json")).resolve(`${PACKAGE_NAME}/package.json`);
		const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
		return typeof manifest.version === "string" ? manifest.version : void 0;
	} catch {
		return;
	}
}
function childCompletion(child) {
	return new Promise((resolveCompletion, rejectCompletion) => {
		child.once("error", rejectCompletion);
		child.once("close", (code, signal) => {
			resolveCompletion({
				code,
				signal
			});
		});
	});
}
function createDeadline(timeoutMs) {
	let timer;
	return {
		promise: new Promise((resolveTimeout) => {
			timer = setTimeout(resolveTimeout, timeoutMs);
			timer.unref();
		}),
		cancel: () => {
			if (timer !== void 0) clearTimeout(timer);
			timer = void 0;
		}
	};
}
async function taskkillProcessTree(pid) {
	if ((await childCompletion(spawn("taskkill.exe", [
		"/PID",
		String(pid),
		"/T",
		"/F"
	], {
		shell: false,
		windowsHide: true,
		stdio: "ignore"
	}))).code !== 0) throw new Error("plugin_update_tree_termination_failed");
}
async function completionWithin(completion, timeoutMs) {
	let timer;
	try {
		return await Promise.race([completion.then(() => true, () => true), new Promise((resolveTimeout) => {
			timer = setTimeout(() => {
				resolveTimeout(false);
			}, timeoutMs);
			timer.unref();
		})]);
	} finally {
		if (timer !== void 0) clearTimeout(timer);
	}
}
function processMissing(error) {
	return error.code === "ESRCH";
}
async function terminateProcessTree(child, completion, platform) {
	if (child.exitCode !== null || child.signalCode !== null) return;
	const pid = child.pid;
	if (pid === void 0) {
		child.kill("SIGKILL");
		if (!await completionWithin(completion, UPDATE_TERMINATION_GRACE_MS)) throw new Error("plugin_update_tree_termination_timeout");
		return;
	}
	if (platform === "win32") {
		try {
			await taskkillProcessTree(pid);
		} catch (error) {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			if (!await completionWithin(completion, UPDATE_TERMINATION_GRACE_MS)) throw new AggregateError([error, /* @__PURE__ */ new Error("plugin_update_tree_termination_timeout")], "plugin update tree termination failed");
			throw error;
		}
		if (!await completionWithin(completion, UPDATE_TERMINATION_GRACE_MS)) {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			if (!await completionWithin(completion, UPDATE_TERMINATION_GRACE_MS)) throw new Error("plugin_update_tree_termination_timeout");
		}
		return;
	}
	try {
		process.kill(-pid, "SIGTERM");
	} catch (error) {
		if (!processMissing(error)) throw error;
		if (!await completionWithin(completion, UPDATE_TERMINATION_GRACE_MS)) throw new Error("plugin_update_tree_termination_timeout");
		return;
	}
	if (await completionWithin(completion, UPDATE_TERMINATION_GRACE_MS)) return;
	try {
		process.kill(-pid, "SIGKILL");
	} catch (error) {
		if (!processMissing(error)) throw error;
	}
	if (!await completionWithin(completion, UPDATE_TERMINATION_GRACE_MS)) throw new Error("plugin_update_tree_termination_timeout");
}
function startUpdateProcess(request) {
	const child = spawn(request.command, [...request.args], {
		cwd: request.cwd,
		detached: request.detached,
		shell: request.shell,
		windowsHide: true,
		stdio: [
			"ignore",
			"ignore",
			"pipe"
		]
	});
	const completion = childCompletion(child);
	return {
		completion,
		...child.stderr === null ? {} : { stderr: child.stderr },
		terminateTree: async () => terminateProcessTree(child, completion, request.platform)
	};
}
function updateFailure(cause) {
	return cause === void 0 ? /* @__PURE__ */ new Error("plugin_update_failed") : new Error("plugin_update_failed", { cause });
}
async function runPnpmUpdate(profileDirectory, version, runtime = {}) {
	if (parseSemver(version) === void 0) throw new Error("plugin_update_unavailable");
	const platform = runtime.platform ?? process.platform;
	const packageSpec = `${PACKAGE_NAME}@${version}`;
	const managed = (runtime.start ?? startUpdateProcess)({
		command: platform === "win32" ? runtime.windowsCommandInterpreter ?? process.env.ComSpec ?? "cmd.exe" : "pnpm",
		args: platform === "win32" ? [
			"/d",
			"/s",
			"/c",
			"pnpm.cmd",
			"add",
			packageSpec
		] : ["add", packageSpec],
		cwd: profileDirectory,
		detached: platform !== "win32",
		platform,
		shell: false
	});
	let diagnostics = "";
	managed.stderr?.on("data", (chunk) => {
		if (diagnostics.length < 4096) diagnostics += Buffer.from(chunk).toString("utf8").slice(0, 4096 - diagnostics.length);
	});
	const completion = managed.completion.then((result) => ({
		kind: "exit",
		result
	}), (error) => ({
		kind: "error",
		error
	}));
	const deadline = (runtime.deadline ?? createDeadline)(runtime.timeoutMs ?? UPDATE_TIMEOUT_MS);
	const first = await Promise.race([completion, deadline.promise.then(() => ({ kind: "timeout" }))]);
	deadline.cancel();
	if (first.kind === "error") throw updateFailure(first.error);
	if (first.kind === "exit") {
		if (first.result.code === 0) return;
		const detail = diagnostics.trim() || `pnpm exited with ${first.result.signal ?? String(first.result.code)}`;
		throw updateFailure(new Error(detail));
	}
	let terminationError;
	try {
		await managed.terminateTree();
	} catch (error) {
		terminationError = error;
	}
	if (terminationError !== void 0) throw updateFailure(terminationError);
	const stopped = await completion;
	if (stopped.kind === "error") throw updateFailure(stopped.error);
	throw updateFailure(/* @__PURE__ */ new Error("plugin update timed out"));
}
/** Cached npm/GitHub release lookup and guarded profile-local package update. */
var PluginReleaseManager = class {
	profileDirectory;
	installedVersion;
	fetcher;
	runner;
	installedVersionReader;
	now;
	cache;
	activeUpdate;
	constructor(options) {
		this.profileDirectory = options.profileDirectory;
		this.installedVersion = options.installedVersion ?? DSH_MOBILE_VERSION;
		this.fetcher = options.fetch ?? globalThis.fetch;
		this.runner = options.runUpdate ?? ((profileDirectory, version) => runPnpmUpdate(profileDirectory, version, options.updateProcess));
		this.installedVersionReader = options.readInstalledVersion ?? readProfileInstalledVersion;
		this.now = options.now ?? Date.now;
	}
	/** Read cached release metadata and suppress external lookup failures. */
	async status(force = false) {
		if (!force && this.cache !== void 0 && this.cache.expiresAt > this.now()) return this.cache.status;
		const updateSupported = isRegistryPluginSpec(this.profileDirectory === void 0 ? void 0 : await profileDependencySpec(this.profileDirectory));
		const npmVersion = fetchNpmVersion(this.fetcher);
		const [npmResult, androidResult, notesResult] = await Promise.allSettled([
			npmVersion,
			fetchAndroidRelease(this.fetcher),
			npmVersion.then((version) => version === void 0 ? void 0 : fetchReleaseNotes(this.fetcher, version))
		]);
		const latestVersion = npmResult.status === "fulfilled" ? npmResult.value : void 0;
		const android = androidResult.status === "fulfilled" ? androidResult.value : void 0;
		const releaseNotes = notesResult.status === "fulfilled" ? notesResult.value : void 0;
		const comparison = latestVersion === void 0 ? void 0 : comparePluginVersions(latestVersion, this.installedVersion);
		const status = Object.freeze({
			installedVersion: this.installedVersion,
			...latestVersion === void 0 ? {} : { latestVersion },
			updateAvailable: updateSupported && comparison === 1,
			updateSupported,
			...android === void 0 ? {} : { androidVersion: android.version },
			androidDownloadUrl: android?.downloadUrl ?? GITHUB_RELEASES_URL,
			...releaseNotes === void 0 ? {} : { releaseNotes }
		});
		this.cache = {
			expiresAt: this.now() + STATUS_CACHE_MS,
			status
		};
		return status;
	}
	/** Install the latest npm release into the active profile, then require a DSH restart. */
	async update() {
		if (this.activeUpdate !== void 0) return this.activeUpdate;
		this.activeUpdate = this.updateOnce();
		try {
			return await this.activeUpdate;
		} finally {
			this.activeUpdate = void 0;
		}
	}
	async updateOnce() {
		const profileDirectory = this.profileDirectory;
		if (profileDirectory === void 0) throw new Error("plugin_update_unsupported");
		const status = await this.status(true);
		if (!status.updateSupported) throw new Error("plugin_update_unsupported");
		if (!status.updateAvailable || status.latestVersion === void 0) throw new Error("plugin_update_unavailable");
		await this.runner(profileDirectory, status.latestVersion);
		const installed = await this.installedVersionReader(profileDirectory);
		if (installed !== status.latestVersion) throw new Error("plugin_update_failed");
		this.cache = void 0;
		return Object.freeze({
			installedVersion: installed,
			restartRequired: true
		});
	}
};
//#endregion
//#region src/file-logger.ts
const MAX_LOG_BYTES = 5242880;
const MAX_QUEUED_BYTES = 262144;
const PATH_PREFIX = "mobile_log";
async function regularLogFile(file) {
	try {
		const entry = await lstat(file);
		if (!entry.isFile() || entry.isSymbolicLink()) throw new Error("mobile_log_target_invalid");
		return entry;
	} catch (error) {
		if (error.code === "ENOENT") return void 0;
		throw error;
	}
}
/** Open a private append-only file before registering a safely disposable Cordis exporter. */
async function installMobileFileLogger(ctx, stateDirectory, options = {}) {
	const directory = join(stateDirectory, "logs");
	const file = join(directory, "dsh-mobile.log");
	const previous = `${file}.1`;
	await ensureManagedDirectory(stateDirectory, directory, PATH_PREFIX);
	const entry = await regularLogFile(file);
	if (entry !== void 0 && entry.size >= MAX_LOG_BYTES) {
		await regularLogFile(previous);
		await removeManagedTree(stateDirectory, previous, PATH_PREFIX);
		await renameManagedPath(stateDirectory, file, previous, PATH_PREFIX);
		await regularLogFile(previous);
		await restrictPrivateFile(previous);
	}
	await assertManagedParents(stateDirectory, file, PATH_PREFIX);
	await regularLogFile(file);
	const handle = await open(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0), 384);
	let stream;
	try {
		const opened = await handle.stat();
		const actual = await regularLogFile(file);
		if (!opened.isFile() || actual === void 0 || actual.dev !== opened.dev || actual.ino !== opened.ino) throw new Error("mobile_log_target_invalid");
		await assertManagedParents(stateDirectory, file, PATH_PREFIX);
		await handle.chmod(384);
		await restrictPrivateFile(file);
		stream = options.createStream?.(handle) ?? handle.createWriteStream({
			encoding: "utf8",
			autoClose: true
		});
	} catch (error) {
		await handle.close();
		throw error;
	}
	let stopped = false;
	let removeExporter;
	const stopLogging = (error) => {
		if (stopped) return;
		stopped = true;
		try {
			Promise.resolve(removeExporter?.()).catch(() => void 0);
		} catch (disposeError) {}
		stream.destroy();
		const candidate = error;
		const code = candidate !== null && typeof candidate === "object" && typeof candidate.code === "string" ? candidate.code : "write_failed";
		try {
			ctx.logger("dsh-mobile").warn("file logging disabled (%s); other logging remains available", code);
		} catch (loggerError) {}
	};
	stream.on("error", stopLogging);
	const closed = finished$1(stream, { cleanup: true }).catch((error) => {
		stopLogging(error);
	});
	const exporter = {
		colors: false,
		maxLength: 16384,
		levels: {
			default: -1,
			"dsh-mobile": 3
		},
		export(message) {
			if (stopped || message.name !== "dsh-mobile") return;
			try {
				const record = {
					timestamp: new Date(message.ts).toISOString(),
					level: message.type,
					logger: message.name,
					message: Logger.format(exporter, message)
				};
				const line = `${JSON.stringify(record)}\n`;
				if (stream.writableLength + Buffer.byteLength(line) > MAX_QUEUED_BYTES) {
					stopLogging(Object.assign(/* @__PURE__ */ new Error("file log queue exhausted"), { code: "backpressure" }));
					return;
				}
				stream.write(line);
			} catch (error) {
				stopLogging(error);
			}
		}
	};
	try {
		removeExporter = ctx.logger.exporter(exporter);
		ctx.effect(() => async () => {
			stopped = true;
			await removeExporter?.();
			stream.end();
			await closed;
		}, "dsh-mobile file logger");
	} catch (error) {
		stopped = true;
		stream.destroy();
		await closed;
		await removeExporter?.();
		throw error;
	}
	return file;
}
//#endregion
//#region src/installation-id.ts
const INSTALLATION_ID_PATTERN = /^[a-f0-9]{64}\n$/u;
const INSTALLATION_ID_BYTES = 65;
async function readInstallationId(file) {
	const entry = await lstat(file);
	if (!entry.isFile() || entry.isSymbolicLink() || entry.size !== INSTALLATION_ID_BYTES) throw new Error("installation_id_invalid");
	const contents = await readFile(file, "utf8");
	if (!INSTALLATION_ID_PATTERN.test(contents)) throw new Error("installation_id_invalid");
	await restrictPrivateFile(file);
	return contents.slice(0, -1);
}
/** Keep one random plugin identity across setup changes, restarts, and FRP resets; creation requires hard-link support in the state directory. */
async function loadOrCreateInstallationId(file) {
	if (!isAbsolute(file)) throw new Error("installation ID path must be absolute");
	const target = resolve(file);
	const directory = dirname(target);
	await ensureManagedDirectory(directory, directory, "installation_id");
	try {
		return await readInstallationId(target);
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
	const temporary = join(directory, `.${basename(target)}.${randomBytes(12).toString("hex")}.tmp`);
	let created = false;
	let failure;
	try {
		await assertManagedParents(directory, temporary, "installation_id");
		const handle = await open(temporary, "wx", 384);
		created = true;
		let writeFailure;
		try {
			await handle.writeFile(`${randomBytes(32).toString("hex")}\n`, "utf8");
		} catch (error) {
			writeFailure = error;
			throw error;
		} finally {
			try {
				await handle.close();
			} catch (closeError) {
				if (writeFailure !== void 0) throw new AggregateError([writeFailure, closeError], "installation ID candidate write and close failed");
				throw closeError;
			}
		}
		await restrictPrivateFile(temporary);
		await assertManagedParents(directory, target, "installation_id");
		try {
			await link(temporary, target);
		} catch (error) {
			if (error.code !== "EEXIST") throw new Error("installation ID publication failed; the state filesystem must support hard links", { cause: error });
		}
		return await readInstallationId(target);
	} catch (error) {
		failure = error;
		throw error;
	} finally {
		if (created) try {
			await assertManagedParents(directory, temporary, "installation_id");
			await unlink(temporary);
		} catch (cleanupError) {
			if (failure !== void 0) throw new AggregateError([failure, cleanupError], "installation ID publication and temporary cleanup failed");
			throw cleanupError;
		}
	}
}
//#endregion
//#region src/state-migration.ts
/** Pre-0.1 state directory created by the `dsh-mobile-apple` package. */
const LEGACY_STATE_DIRECTORY = "mobile-access-apple";
/** Written after a successful copy so diagnostics can explain where the data came from. */
const STATE_MIGRATION_MARKER = "state-migration.json";
async function directoryHasEntries(path) {
	try {
		return (await readdir(path)).length > 0;
	} catch {
		return false;
	}
}
async function isDirectory(path) {
	try {
		return (await stat(path)).isDirectory();
	} catch {
		return false;
	}
}
/**
* `setup.json` stores absolute certificate paths. After a directory copy they
* still point at the legacy folder, which keeps working only until that folder
* is cleaned up; rewrite them to the new home so the CA and TLS leaf survive
* independently of the old directory.
*/
async function rewriteLegacySetupPaths(stateDirectory, legacyDirectory) {
	const target = resolve(stateDirectory);
	const legacy = resolve(legacyDirectory);
	const setupFile = join(target, "setup.json");
	let raw;
	try {
		raw = await readFile(setupFile, "utf8");
	} catch {
		return false;
	}
	if (!raw.includes(legacy)) return false;
	const rewritten = raw.split(legacy).join(target);
	try {
		JSON.parse(rewritten);
	} catch {
		return false;
	}
	await writeFile(setupFile, rewritten, "utf8");
	return true;
}
/**
* Copy the legacy `~/.dsh/mobile-access-apple` directory into the renamed
* `~/.dsh/yuyuan-host` location once, before any file in it is read.
*
* Paired devices, certificates and saved remote-access settings all live in
* that directory, so a rename without this step would silently unpair every
* phone. The copy never deletes the source: a failed upgrade can always roll
* back to the previous package version with its state intact.
*/
async function migrateLegacyStateDirectory(stateDirectory, legacyName = LEGACY_STATE_DIRECTORY) {
	const target = resolve(stateDirectory);
	const legacy = join(dirname(target), legacyName);
	if (resolve(legacy) === target) return {
		migrated: false,
		skipped: "same-directory"
	};
	if (!await isDirectory(legacy)) return {
		migrated: false,
		skipped: "no-legacy"
	};
	if (await directoryHasEntries(target)) {
		await rewriteLegacySetupPaths(target, legacy);
		return {
			migrated: false,
			from: legacy,
			skipped: "target-present"
		};
	}
	await mkdir(dirname(target), { recursive: true });
	await cp(legacy, target, {
		recursive: true,
		force: false,
		errorOnExist: false,
		preserveTimestamps: true,
		verbatimSymlinks: true
	});
	await rewriteLegacySetupPaths(target, legacy);
	await writeFile(join(target, STATE_MIGRATION_MARKER), `${JSON.stringify({
		from: legacy,
		migratedAt: (/* @__PURE__ */ new Date()).toISOString(),
		package: "yuyuan-host"
	}, null, 2)}\n`, "utf8");
	return {
		migrated: true,
		from: legacy
	};
}
//#endregion
//#region src/gateway-identity.ts
/**
* Use the persisted installation identity for an unpinned, automatically identified entry.
* @param config - Validated gateway configuration containing the legacy identity.
* @param installationId - Confirmed random identity read from this installation's state.
* @param explicitIdentity - Whether the operator supplied the gateway identity.
* @returns Configuration retaining certificate/operator identities or the new and legacy public identities.
*/
function withInstallationIdentity(config, installationId, explicitIdentity) {
	if (config.pairingCaFile !== void 0 || explicitIdentity) return config;
	return Object.freeze({
		...config,
		instanceId: installationId,
		legacyInstanceId: config.instanceId
	});
}
//#endregion
//#region src/lan-setup.ts
const FIREWALL_TCP_RULE = "DSH Mobile HTTPS";
const FIREWALL_UDP_RULE = "DSH Mobile Discovery";
async function runElevatedPowerShell(script) {
	await execFileText("powershell.exe", [
		"-NoProfile",
		"-NonInteractive",
		"-Command",
		[
			"$ErrorActionPreference = 'Stop'; $process = Start-Process -FilePath 'powershell.exe' -Verb RunAs -WindowStyle Hidden -Wait -PassThru",
			`  -ArgumentList @('-NoProfile','-NonInteractive','-EncodedCommand','${Buffer.from(script, "utf16le").toString("base64")}')`,
			"; exit $process.ExitCode"
		].join(" ")
	], { windowsHide: true });
}
/** Install the two Windows inbound rules used by the managed LAN listener. */
async function configureWindowsFirewall(port) {
	if (process.platform !== "win32") return;
	await runElevatedPowerShell([
		"$ErrorActionPreference = 'Stop'",
		`Get-NetFirewallRule -DisplayName '${FIREWALL_TCP_RULE}' -ErrorAction SilentlyContinue | Remove-NetFirewallRule`,
		`Get-NetFirewallRule -DisplayName '${FIREWALL_UDP_RULE}' -ErrorAction SilentlyContinue | Remove-NetFirewallRule`,
		`New-NetFirewallRule -DisplayName '${FIREWALL_TCP_RULE}' -Direction Inbound -Action Allow -Protocol TCP -LocalPort ${String(port)} -RemoteAddress LocalSubnet -Profile Any | Out-Null`,
		`New-NetFirewallRule -DisplayName '${FIREWALL_UDP_RULE}' -Direction Inbound -Action Allow -Protocol UDP -LocalPort ${String(port)} -RemoteAddress LocalSubnet -Profile Any | Out-Null`
	].join("; "));
}
/** Generate private TLS material and persist a managed setup selected by the user. */
async function prepareManagedLanSetup(options) {
	if (!isAbsolute(options.setupFile) || !isAbsolute(options.controlFile)) throw new Error("managed LAN setup paths must be absolute");
	if (!Number.isSafeInteger(options.listenPort) || options.listenPort < 1024 || options.listenPort > 65535) throw new Error("managed LAN listenPort must be from 1024 through 65535");
	if (!Number.isSafeInteger(options.dshPort) || options.dshPort < 1024 || options.dshPort > 65535) throw new Error("managed LAN dshPort must be from 1024 through 65535");
	const directory = dirname(options.setupFile);
	const tlsDirectory = join(directory, "tls");
	await mkdir(tlsDirectory, {
		recursive: true,
		mode: 448
	});
	const managedTls = {
		mode: "managed",
		caCertFile: join(tlsDirectory, "ca.pem"),
		caKeyFile: join(tlsDirectory, "ca-key.pem"),
		certFile: join(tlsDirectory, "server-cert.pem"),
		keyFile: join(tlsDirectory, "server-key.pem")
	};
	const ca = await ensureManagedCa(managedTls, {
		certFile: join(tlsDirectory, "cert.pem"),
		keyFile: join(tlsDirectory, "key.pem")
	});
	const setup = {
		version: 2,
		networkInterface: options.network.name,
		listenPort: options.listenPort,
		upstreamOrigin: `http://127.0.0.1:${String(options.dshPort)}`,
		tls: managedTls
	};
	await refreshManagedServerCertificate(setup, options.network.address);
	const androidCertificate = join(tlsDirectory, "dsh-mobile-ca.cer");
	await writeFile(androidCertificate, ca.raw, { mode: 384 });
	await Promise.all([...Object.values(managedTls).filter((value) => value !== "managed").map((file) => restrictPrivateFile(file)), restrictPrivateFile(androidCertificate)]);
	if (options.configureFirewall) await configureWindowsFirewall(options.listenPort);
	await Promise.all([writeFile(options.setupFile, `${JSON.stringify({
		...setup,
		tls: Object.fromEntries(Object.entries(setup.tls).map(([key, value]) => [key, typeof value === "string" ? value.replaceAll("\\", "/") : value]))
	}, null, 2)}\n`, { mode: 384 }), writeFile(options.controlFile, "{\"version\":1,\"enabled\":true}\n", { mode: 384 })]);
	await Promise.all([restrictPrivateFile(options.setupFile), restrictPrivateFile(options.controlFile)]);
	return Object.freeze({
		setup: Object.freeze(setup),
		network: Object.freeze({ ...options.network }),
		origin: `https://${options.network.address}:${String(options.listenPort)}`,
		androidCertificate
	});
}
//#endregion
//#region src/plugin.ts
/**
* 把账号视图补成可渲染的二维码：轮询和自动换码同样要带新的 qrSvg，
* 否则手机上的码会停在旧值，扫码后提示“授权码无效”。
*/
async function accountViewWithQr(view) {
	if (view.status !== "pending" || typeof view.qrPayload !== "string") return view;
	const qrSvg = await QRCode.toString(view.qrPayload, {
		type: "svg",
		margin: 1,
		width: 220,
		errorCorrectionLevel: "M",
		color: {
			dark: "#101613",
			light: "#00000000"
		}
	});
	return {
		...view,
		qrSvg
	};
}
/** Stable Cordis plugin name. Independent from the stock plugin so both can load without duplicate factory registration. */
const name = "dsh-yuyuan-m";
/** The stock WebServer serves the control card; Connection authenticates the loopback DSH origin. Integration services power the built-in dsh-context + dsh-agent-teams plugins. */
const inject = [
	"webServer",
	"commands",
	"connection",
	"tools",
	"llm",
	"subagents",
	"systemPrompt",
	"agents",
	"sessionProjections",
	"workspaceRegistry"
];
/** Run cleanup steps in ownership order and report every failure after all steps settle. */
async function settleCleanupSteps(steps) {
	const errors = [];
	for (const step of steps) try {
		await step();
	} catch (error) {
		errors.push(error);
	}
	if (errors.length === 1 && errors[0] instanceof Error) throw errors[0];
	if (errors.length > 0) throw new AggregateError(errors, "DSH Mobile cleanup failed");
}
/**
* Resolve the DSH launch-token URL the gateway exchanges for its upstream cookie.
*
* A layer that disables DSH browser authentication — dsh-lan-access with
* `noAuth: true` replaces `authenticatedUrl` with one returning the bare origin
* — produces a URL with no query string, so it cannot carry a launch token. That
* is a legitimate "this upstream needs no browser auth" signal: report no URL and
* the gateway proxies without a cookie instead of failing every route with
* `upstream_unavailable`. A token-bearing URL keeps the existing exchange, and a
* connection service that is absent or returns a malformed URL keeps failing
* closed. Only parsing is guarded: a connection service that throws still fails
* plugin activation loudly rather than silently proxying without authentication.
*/
function upstreamAuthenticatedUrl(ctx, upstreamOrigin) {
	const connection = ctx.connection;
	if (typeof connection?.authenticatedUrl === "function") try {
		const authenticatedUrl = connection.authenticatedUrl(upstreamOrigin.origin);
		if (new URL(authenticatedUrl).search !== "") return authenticatedUrl;
	} catch {}
	try {
		const entries = [];
		const webServer = ctx.webServer;
		const emit = ctx.emit;
		if (typeof emit === "function") emit.call(ctx, webServer, "webserver/entry-url", upstreamOrigin.origin, entries);
		for (const entry of entries) {
			if (typeof entry.url !== "string") continue;
			try {
				const candidate = new URL(entry.url);
				if (candidate.origin === upstreamOrigin.origin && candidate.search !== "" && candidate.hash === "") return candidate.href;
			} catch {
				continue;
			}
		}
	} catch {}
}
function installedDshVersion() {
	try {
		const manifest = createRequire(import.meta.url)("@deepseek-ai/dsh-host-webserver/package.json");
		if (manifest === null || typeof manifest !== "object") return "unknown";
		const version = manifest.version;
		return typeof version === "string" && version !== "" ? version : "unknown";
	} catch {
		return "unknown";
	}
}
async function withTimeout(promise, ms, label) {
	return Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(/* @__PURE__ */ new Error(label + " timeout after " + ms + "ms")), ms))]);
}
function mapAdminError(error) {
	if (error instanceof HttpError) return error;
	if (error instanceof MobileExtensionError) return new HttpError(error.status, error.code);
	const code = error.code;
	if (error instanceof Error && error.message.includes("spawn UNKNOWN")) return new HttpError(409, "frp_component_launch_failed");
	if (code === "EADDRNOTAVAIL") return new HttpError(409, "network_address_changed");
	if (code === "EADDRINUSE") return new HttpError(409, "listen_port_in_use");
	if (error instanceof Error && error.message.startsWith("saved LAN interface ")) return new HttpError(409, "network_interface_unavailable");
	if (error instanceof Error && error.message === "cpolar_authtoken_invalid") return new HttpError(400, "cpolar_authtoken_invalid");
	if (error instanceof Error && error.message.startsWith("cpolar_")) return new HttpError(409, error.message);
	if (error instanceof Error && error.message.startsWith("cloudflared_")) return new HttpError(409, error.message);
	if (error instanceof Error && [
		"frp_server_address_invalid",
		"frp_server_port_invalid",
		"frp_token_invalid",
		"frp_public_origin_invalid",
		"frp_settings_invalid"
	].includes(error.message)) return new HttpError(400, error.message);
	if (error instanceof Error && error.message.startsWith("frp_")) return new HttpError(409, error.message);
	if (error instanceof Error && [
		"origin_settings_invalid",
		"origin_public_origin_invalid",
		"origin_listen_host_invalid",
		"origin_listen_port_invalid",
		"origin_listen_port_reserved",
		"origin_allowed_cidrs_invalid"
	].includes(error.message)) return new HttpError(400, error.message);
	if (error instanceof Error && error.message.startsWith("origin_")) return new HttpError(409, error.message);
	if (error instanceof Error && error.message.startsWith("vps_")) return new HttpError(409, error.message);
	if (error instanceof Error && error.message === "plugin_update_failed") return new HttpError(500, error.message);
	if (error instanceof Error && error.message.startsWith("plugin_update_")) return new HttpError(409, error.message);
	if (error instanceof Error && error.message.startsWith("lan_setup_")) return new HttpError(409, error.message);
	return new HttpError(500, "internal_error");
}
const SETUP_KEYS = /* @__PURE__ */ new Set([
	"version",
	"publicOrigin",
	"listenHost",
	"listenPort",
	"upstreamOrigin",
	"publicAuthorities",
	"allowedCidrs",
	"instanceId",
	"pairingCaFile",
	"tls"
]);
/** True when path names a regular file (not a directory or symlink). */
async function existsRegularFile(path) {
	try {
		const info = await lstat(path);
		return info.isFile() && !info.isSymbolicLink();
	} catch {
		return false;
	}
}
function withoutSetupKeys(config) {
	const merged = { ...config };
	for (const key of SETUP_KEYS) if (key !== "version") delete merged[key];
	return merged;
}
async function loadSetup(config) {
	if (config.setupFile === void 0) return {
		kind: "fixed",
		config
	};
	if (!isAbsolute(config.setupFile)) throw new Error("setupFile must be an absolute file path");
	let source;
	try {
		source = await readFile(resolve(config.setupFile), "utf8");
	} catch (error) {
		if (error.code === "ENOENT") return {
			kind: "unconfigured",
			config,
			setupFile: resolve(config.setupFile)
		};
		throw error;
	}
	let parsed;
	try {
		parsed = JSON.parse(source);
	} catch (error) {
		throw new Error("mobile setup file is not valid JSON", { cause: error });
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("mobile setup file must be an object");
	const record = parsed;
	if (record.version === 2) return {
		kind: "managed",
		config: withoutSetupKeys(config),
		setup: parseManagedSetup(record),
		setupFile: resolve(config.setupFile)
	};
	if (record.version !== 1 || Reflect.ownKeys(record).some((key) => typeof key !== "string" || !SETUP_KEYS.has(key))) throw new Error("mobile setup file has an unsupported format");
	const { version: _version, ...setup } = record;
	delete setup.upstreamOrigin;
	return {
		kind: "fixed",
		config: {
			...withoutSetupKeys(config),
			...setup
		}
	};
}
function loopbackTemplate(loaded, webServerPort) {
	const base = withoutSetupKeys(loaded.config);
	const activeUpstreamOrigin = `http://127.0.0.1:${String(webServerPort)}`;
	return parseGatewayConfig({
		...base,
		...loaded.kind === "managed" ? { upstreamOrigin: activeUpstreamOrigin } : { upstreamOrigin: loaded.config.upstreamOrigin ?? activeUpstreamOrigin },
		listenHost: "127.0.0.1",
		listenPort: 0,
		publicAuthorities: ["127.0.0.1"],
		allowedCidrs: ["127.0.0.0/8"],
		tls: { mode: "disabled" }
	});
}
async function stableInstanceId(loaded, template) {
	if (loaded.kind !== "managed") return loaded.config.instanceId ?? template.instanceId;
	return new X509Certificate(await readFile(loaded.setup.tls.caCertFile)).fingerprint256.replaceAll(":", "").toLowerCase();
}
function remoteGatewayConfig(template, publicOrigin, stateFile, instanceId, listenPort = 0, legacyInstanceId) {
	const origin = new URL(publicOrigin);
	if (origin.protocol !== "https:" || origin.username !== "" || origin.password !== "" || origin.pathname !== "/" || origin.search !== "" || origin.hash !== "") throw new Error("remote public origin must be an HTTPS origin");
	const publicAuthority = origin.port === "" ? `${origin.hostname}:443` : origin.host;
	const { pairingCaFile: _pairingCaFile, ...shared } = template;
	return Object.freeze({
		...shared,
		listenHost: "127.0.0.1",
		listenPort,
		authorities: Object.freeze([parseAuthority(publicAuthority)]),
		allowedCidrs: Object.freeze([parseCidr("127.0.0.0/8")]),
		stateFile,
		instanceId,
		...legacyInstanceId === void 0 ? {} : { legacyInstanceId },
		tls: Object.freeze({ mode: "disabled" }),
		publicTls: true,
		discovery: false
	});
}
/**
* Gateway config for the self-signed FRP ingress.
*
* Unlike {@link remoteGatewayConfig}, the gateway itself is the TLS endpoint:
* frps only forwards raw TCP, so the listener speaks HTTPS with the leaf that
* `pairingCaFile` signed, and the pairing CA is deliberately retained so the
* gateway can serve `GET /mobile-access/ca.cer` for the app to pin. The listener
* stays on loopback because the public entry is the frps TCP proxy, never a
* direct bind.
*/
function frpIngressGatewayConfig(template, settings, stateFile, ingress, listenPort = 0, identity = ingress.caFingerprint) {
	if (!isFrpSelfSignedIngress(settings)) throw new Error("frp_entry_tls_invalid");
	const publicAuthority = `${new URL(settings.publicOrigin).hostname}:${String(resolveFrpPublicPort(settings))}`;
	const { pairingCaFile: _templateCaFile, ...shared } = template;
	return Object.freeze({
		...shared,
		listenHost: "127.0.0.1",
		listenPort,
		authorities: Object.freeze([parseAuthority(publicAuthority)]),
		allowedCidrs: Object.freeze([parseCidr("127.0.0.0/8")]),
		stateFile,
		instanceId: identity,
		pairingCaFile: ingress.paths.caCertFile,
		pairingCaFingerprint: ingress.caFingerprint,
		tls: Object.freeze({
			mode: "provided",
			certFile: ingress.paths.certFile,
			keyFile: ingress.paths.keyFile
		}),
		publicTls: true,
		discovery: false
	});
}
/**
* CA the FRP start-up self-check must pin, read from the ingress directory.
*
* The self-signed entry presents a leaf signed by this CA, which is absent from
* the system trust store, so the probe must anchor it exactly as the app does
* when it pins `pairingCaFile`. The public-CA entry answers with a publicly
* trusted certificate and therefore returns `undefined` (system trust store).
* An unreadable self-signed CA fails explicitly: falling back to the system
* trust store would hide a broken pairing identity behind a start timeout.
*/
async function readFrpIngressTrustAnchor(settings, stateFile, ownedRoot = dirname(stateFile)) {
	if (!isFrpSelfSignedIngress(settings)) return void 0;
	try {
		const file = frpIngressPaths(stateFile).caCertFile;
		await assertManagedParents(ownedRoot, file, "frp_ingress");
		const entry = await lstat(file);
		if (!entry.isFile() || entry.isSymbolicLink()) throw new Error("frp_ingress_file_invalid");
		return await readFile(file, "utf8");
	} catch (error) {
		throw new Error("frp_ingress_ca_invalid", { cause: error });
	}
}
/** Reuse remote HTTPS policy while binding a separately validated private HTTP origin. */
function originGatewayConfig(template, settings, stateFile, instanceId, listenPort = settings.listenPort, legacyInstanceId) {
	const validated = parseOriginSettings(settings);
	if (listenPort !== 0) validateOriginListenPort(listenPort);
	return Object.freeze({
		...remoteGatewayConfig(template, validated.publicOrigin, stateFile, instanceId, listenPort, legacyInstanceId),
		listenHost: validated.listenHost,
		allowedCidrs: Object.freeze(validated.allowedCidrs.map(parseCidr))
	});
}
function remoteControlPayload(provider, status, gateway, providerStatuses, cpolarComponent, cloudflaredComponent, cloudflaredConfiguration, frpComponent, frpConfiguration, originConfiguration, caddyComponentStatus) {
	return {
		provider,
		running: status.enabled,
		state: status.state,
		...status.origin === void 0 ? {} : { origin: status.origin },
		...status.backendOrigin === void 0 ? {} : { backendOrigin: status.backendOrigin },
		...status.loginUrl === void 0 ? {} : { loginUrl: status.loginUrl },
		...status.setupUrl === void 0 ? {} : { setupUrl: status.setupUrl },
		...status.errorCode === void 0 ? {} : { errorCode: status.errorCode },
		...gateway === void 0 ? {} : { extensions: gateway.extensionStatus() },
		providers: {
			tailscale: {
				bundled: true,
				running: providerStatuses.tailscale.enabled,
				state: providerStatuses.tailscale.state
			},
			cpolar: {
				bundled: false,
				running: providerStatuses.cpolar.enabled,
				state: providerStatuses.cpolar.state,
				component: cpolarComponent
			},
			cloudflared: {
				bundled: false,
				running: providerStatuses.cloudflared.enabled,
				state: providerStatuses.cloudflared.state,
				component: cloudflaredComponent,
				configuration: cloudflaredConfiguration
			},
			frp: {
				bundled: false,
				running: providerStatuses.frp.enabled,
				state: providerStatuses.frp.state,
				component: frpComponent,
				configuration: frpConfiguration
			},
			origin: {
				bundled: true,
				running: providerStatuses.origin.enabled,
				state: providerStatuses.origin.state,
				configuration: originConfiguration,
				component: caddyComponentStatus
			}
		}
	};
}
/** Mount the resident control route and its optional authenticated LAN gateway. */
async function applyImpl(ctx, config) {
	const configuredStateFile = typeof config.stateFile === "string" && config.stateFile !== "" ? config.stateFile : void 0;
	const stateMigration = configuredStateFile === void 0 ? { migrated: false } : await migrateLegacyStateDirectory(dirname(configuredStateFile)).catch((error) => {
		ctx.logger("dsh-mobile").error("state directory migration failed: %o", error);
		return { migrated: false };
	});
	const dshVersion = installedDshVersion();
	const loaded = await loadSetup(config);
	const mobileAccess = createMobileAccessService(ctx);
	const template = loopbackTemplate(loaded, ctx.webServer.port);
	const upstreamLoginUrl = () => upstreamAuthenticatedUrl(ctx, template.upstreamOrigin);
	const instanceId = await stableInstanceId(loaded, template);
	const stateDirectory = dirname(template.stateFile);
	let connectPolicy = await readConnectPolicy(stateDirectory);
	const logFile = await installMobileFileLogger(ctx, stateDirectory);
	const logger = ctx.logger("dsh-mobile");
	logger.info("logging initialized file=%s", logFile);
	if (stateMigration.migrated) logger.info("state migrated from %s", stateMigration.from);
	const installedIntegrations = await installIntegrations(ctx, logger);
	if (installedIntegrations.length > 0) logger.info("built-in integrations active: %o", installedIntegrations);
	const taskEventHub = new TaskEventHub();
	const disposeTaskEvents = watchTaskCompletions(ctx, {
		onTaskCompleted: (event) => taskEventHub.broadcast(event),
		log(event, fields) {
			logger.info("task event=%s fields=%o", event, fields);
		}
	});
	const remoteDirectory = join(stateDirectory, "remote");
	const remoteDeviceFile = join(remoteDirectory, "devices.json");
	const sharedDeviceStore = new UnionDeviceStore([new JsonDeviceStore(template.stateFile, template.maxDevices), new JsonDeviceStore(remoteDeviceFile, template.maxDevices)], template.maxDevices);
	const sharedAccess = new AccessController(sharedDeviceStore, {
		pairingInstanceId: instanceId,
		...template.legacyInstanceId === void 0 ? {} : { legacyInstanceId: template.legacyInstanceId },
		pairingTtlMs: template.pairingTtlMs,
		deviceTtlMs: template.deviceTtlMs,
		sessionTtlMs: template.sessionTtlMs,
		maxDevices: template.maxDevices,
		maxSessions: template.maxSessions,
		rateLimitWindowMs: template.rateLimitWindowMs,
		maxPairingAttempts: template.maxPairingAttempts,
		maxRateLimitKeys: template.maxRateLimitKeys
	});
	await sharedAccess.initialize();
	let hostEntryTableSource;
	const currentHostEntries = () => hostEntryTableSource?.() ?? [];
	const currentHostEntryOrigins = () => hostEntryOrigins(currentHostEntries());
	const configuredDshHome = process.env.DSH_HOME?.trim();
	const releaseManager = new PluginReleaseManager({ profileDirectory: releaseProfileDirectory(ctx, configuredDshHome === void 0 || configuredDshHome === "" ? dirname(stateDirectory) : resolve(configuredDshHome), process.argv.slice(2)) });
	const remoteProviderStore = new JsonRemoteProviderStore(join(remoteDirectory, "provider.json"), configuredRemoteProvider(process.env));
	const initialRemoteProvider = (await remoteProviderStore.load()).provider;
	const cpolarComponent = new CpolarComponentManager({ stateDirectory });
	await cpolarComponent.initialize();
	const cloudflaredComponent = new CloudflaredComponentManager({ stateDirectory });
	await cloudflaredComponent.initialize();
	const frpComponent = new FrpComponentManager({ stateDirectory });
	await frpComponent.initialize();
	const frpIdentity = await loadOrCreateInstallationId(join(stateDirectory, "installation-id"));
	const p2pLocalOrigin = `http://127.0.0.1:${String(ctx.webServer.port)}`;
	const p2pUpstreamAuthUrl = () => upstreamAuthenticatedUrl(ctx, new URL(p2pLocalOrigin));
	let p2pMobileGateway;
	const metasteerAccountServerUrls = () => {
		const override = process.env.MST_SERVER_URL?.trim() ?? "";
		return override === "" ? bundledAccountServerUrls() : [override];
	};
	const metasteerAccount = new MetasteerAccountManager({
		stateFile: join(stateDirectory, "metasteer-account.json"),
		instanceId,
		version: DSH_MOBILE_VERSION,
		localOrigin: p2pLocalOrigin,
		mobileGateway: () => p2pMobileGateway?.(),
		serverUrls: metasteerAccountServerUrls(),
		upstreamAuthenticatedUrl: p2pUpstreamAuthUrl
	});
	try {
		await metasteerAccount.initialize();
	} catch (error) {
		logger.warn("Metasteer account state could not be restored: %s", error instanceof Error ? error.message : String(error));
	}
	const remoteInstanceId = instanceId;
	const frpConfig = new FrpConfigStore(join(remoteDirectory, "frp", "config"), frpProxyName(frpIdentity), stateDirectory);
	await frpConfig.initialize();
	const originConfig = new OriginConfigStore(join(remoteDirectory, "origin", "config"), stateDirectory);
	await originConfig.initialize();
	const caddyComponent = new CaddyComponentManager({ stateDirectory });
	await caddyComponent.initialize();
	const caddyConfig = new CaddyConfigStore(stateDirectory);
	await caddyConfig.initialize();
	const cloudflaredTunnel = new CloudflaredTunnelStore(join(remoteDirectory, "cloudflared"), stateDirectory);
	await cloudflaredTunnel.initialize();
	let lanSnapshot = () => ({ running: false });
	installControlBridge(ctx, stateDirectory, mobileAccess, async () => {
		const account = await metasteerAccount.status().catch(() => void 0);
		const frp = remoteControllers.frp.status();
		return {
			hostInstanceId: instanceId,
			connect: {
				preferLan: connectPolicy.preferLan,
				autoReconnect: connectPolicy.autoReconnect
			},
			...frp === void 0 ? {} : { frp: {
				enabled: frp.enabled === true,
				state: String(frp.state ?? "off"),
				...frp.origin === void 0 ? {} : { origin: frp.origin },
				...frp.verified === void 0 ? {} : { verified: frp.verified },
				...frp.errorCode === void 0 ? {} : { errorCode: frp.errorCode }
			} },
			...account?.p2p === void 0 ? {} : { p2p: account.p2p },
			...(() => {
				try {
					const status = remoteController().status();
					return { remoteAccess: {
						authorized: status.enabled === true,
						ready: status.enabled === true && String(status.state ?? "") === "ready",
						provider: remoteProviders.selected
					} };
				} catch {
					return {};
				}
			})(),
			entries: currentHostEntries().map((entry) => ({
				origin: entry.origin,
				kind: entry.kind,
				verified: entry.verified
			})),
			lan: (() => {
				let snapshot;
				try {
					snapshot = lanSnapshot();
				} catch {
					return { enabled: false };
				}
				const origin = typeof snapshot.lanOrigin === "string" ? snapshot.lanOrigin : void 0;
				let port;
				if (origin !== void 0) try {
					const parsed = Number(new URL(origin).port);
					if (Number.isSafeInteger(parsed) && parsed > 0) port = parsed;
				} catch {}
				return {
					enabled: snapshot.running === true,
					...origin === void 0 ? {} : { origin },
					...port === void 0 ? {} : { port }
				};
			})()
		};
	});
	const unregisterBuiltin = mobileAccess.registerExtension({
		schemaVersion: 1,
		id: "computer-images",
		name: "Computer images",
		version: "1.0.0",
		description: "Authenticated computer-side image browser",
		routes: [{
			method: "GET",
			path: "list",
			async handle(request) {
				return {
					status: 200,
					contentType: "application/json; charset=utf-8",
					body: JSON.stringify(await listComputerImages(request.query.get("path")))
				};
			}
		}, {
			method: "GET",
			path: "image",
			async handle(request) {
				const image = await readComputerImage(request.query.get("path"));
				return {
					status: 200,
					contentType: image.contentType,
					headers: { "content-disposition": `inline; filename*=UTF-8''${encodeURIComponent(image.name)}` },
					body: image.body
				};
			}
		}]
	});
	const webSocketPaths = new WebSocketPathStore(join(stateDirectory, "websocket-paths.json"));
	await webSocketPaths.load();
	const blockedUpgradePaths = new BlockedUpgradePathLog();
	const clientModulePreferences = new ClientModulePreferenceStore(join(stateDirectory, "client-modules.json"), template.excludedClientModules);
	await clientModulePreferences.initialize();
	let p2pGateway;
	let p2pCaFile;
	try {
		const p2pTlsDirectory = join(stateDirectory, "p2p-tls");
		await mkdir(p2pTlsDirectory, {
			recursive: true,
			mode: 448
		});
		const caCertFile = join(p2pTlsDirectory, "ca.pem");
		const caKeyFile = join(p2pTlsDirectory, "ca-key.pem");
		const certFile = join(p2pTlsDirectory, "server-cert.pem");
		const keyFile = join(p2pTlsDirectory, "server-key.pem");
		await ensureManagedCa({
			mode: "managed",
			caCertFile,
			caKeyFile,
			certFile,
			keyFile
		});
		await issueServerCertificate({
			caCertFile,
			caKeyFile
		}, {
			commonName: "Yuyuan Host P2P",
			ipAddresses: ["127.0.0.1"],
			dnsNames: ["localhost"]
		}, {
			certFile,
			keyFile
		});
		const candidate = new MobileAccessGateway(parseGatewayConfig({
			...withoutSetupKeys(loaded.config),
			upstreamOrigin: template.upstreamOrigin.origin,
			listenHost: "127.0.0.1",
			listenPort: 0,
			publicAuthorities: ["127.0.0.1"],
			allowedCidrs: ["127.0.0.0/8"],
			stateFile: template.stateFile,
			instanceId,
			tls: {
				mode: "provided",
				certFile,
				keyFile
			}
		}), sharedDeviceStore, mobileAccess, upstreamLoginUrl, webSocketPaths, blockedUpgradePaths, void 0, clientModulePreferences, (entry) => {
			logger.warn("p2p auth failure %s", JSON.stringify(entry));
		}, (entry) => {
			logger.warn("p2p http failure %s", JSON.stringify(entry));
		}, sharedAccess);
		candidate.setDynamicPublicEntries(currentHostEntryOrigins);
		await candidate.start();
		p2pGateway = candidate;
		p2pCaFile = caCertFile;
		logger.info("P2P loopback gateway ready at %s", candidate.address().origin);
	} catch (error) {
		logger.warn("P2P loopback gateway unavailable: %s", error instanceof Error ? error.message : String(error));
	}
	let lanGateway;
	p2pMobileGateway = () => {
		if (p2pGateway !== void 0 && p2pCaFile !== void 0) try {
			const port = p2pGateway.address().port;
			return {
				origin: `https://127.0.0.1:${String(port)}`,
				caFile: p2pCaFile
			};
		} catch {}
		if (lanGateway === void 0) return void 0;
		try {
			const port = lanGateway.address().port;
			if (lanGateway.config.tls.mode !== "provided") return void 0;
			const caFile = lanGateway.config.tls.caFile ?? (loaded.kind === "managed" ? loaded.setup.tls.caCertFile : void 0) ?? lanGateway.config.tls.certFile;
			return {
				origin: `https://127.0.0.1:${String(port)}`,
				caFile
			};
		} catch {
			return;
		}
	};
	let preparedLanSetup;
	let trustedNetworksRestartRequired = false;
	let trustedNetworksWrite = Promise.resolve();
	let adminClosing = false;
	const startGateway = async (candidateConfig) => {
		const candidate = new MobileAccessGateway(withInstallationIdentity(parseGatewayConfig({
			...candidateConfig,
			upstreamOrigin: template.upstreamOrigin.origin
		}), frpIdentity, candidateConfig.instanceId !== void 0), sharedDeviceStore, mobileAccess, upstreamLoginUrl, webSocketPaths, blockedUpgradePaths, (source, code) => {
			logger.warn("%s discovery degraded while DSH remains available: %s", source, code);
		}, clientModulePreferences, (entry) => {
			logger.warn("auth failure %s", JSON.stringify(entry));
		}, (entry) => {
			logger.warn("http failure %s", JSON.stringify(entry));
		}, sharedAccess);
		candidate.setDynamicPublicEntries(currentHostEntryOrigins);
		await candidate.start();
		lanGateway = candidate;
		const removeTaskSink = taskEventHub.add(candidate);
		return { close: async () => {
			if (lanGateway === candidate) lanGateway = void 0;
			removeTaskSink();
			await candidate.close();
		} };
	};
	const startRuntime = async () => {
		if (loaded.kind === "unconfigured") throw new Error(preparedLanSetup === void 0 ? "lan_setup_required" : "lan_setup_restart_required");
		if (loaded.kind === "fixed") return startGateway(loaded.config);
		const following = new FollowingMobileAccessRuntime(async () => {
			const network = selectLanNetwork(void 0, loaded.setup.networkInterface);
			return {
				key: `${network.name}\0${network.address}\0${network.cidr}`,
				start: async () => startGateway({
					...loaded.config,
					...await materializeManagedSetup(loaded.setup)
				})
			};
		}, (error) => {
			process.emitWarning(`DSH Mobile could not follow the current LAN address: ${error instanceof Error ? error.message : String(error)}`, { code: "DSH_MOBILE_NETWORK_REFRESH" });
		});
		try {
			await following.initialize(2e3);
		} catch (error) {
			if (!isNetworkSelectionError(error)) throw error;
			const detail = error instanceof Error ? error.message : String(error);
			process.emitWarning(`DSH Mobile: ${detail}; mobile access stays dormant until the network returns or setup is re-run — DSH itself keeps running.`, { code: "DSH_MOBILE_NETWORK_UNAVAILABLE" });
			following.beginPolling(2e3);
		}
		return following;
	};
	const lanControlFile = parseControlFile(config.controlFile);
	const lanControlStore = new JsonMobileAccessControlStore(lanControlFile, config.initiallyEnabled);
	if (loaded.kind === "unconfigured" && (await lanControlStore.load()).enabled) await lanControlStore.save({
		version: 1,
		enabled: false
	});
	const lanController = new MobileAccessGatewayController(lanControlStore, startRuntime);
	const legacyCpolarDeviceFile = join(remoteDirectory, "cpolar", "devices.json");
	if (initialRemoteProvider === "cpolar") try {
		await lstat(remoteDeviceFile);
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
		try {
			await copyFile(legacyCpolarDeviceFile, remoteDeviceFile);
		} catch (copyError) {
			if (copyError.code !== "ENOENT") throw copyError;
		}
	}
	const createRemoteGateway = async (publicOrigin, listenPort = 0) => {
		const candidate = new MobileAccessGateway(remoteGatewayConfig(template, publicOrigin, remoteDeviceFile, remoteInstanceId, listenPort, instanceId), sharedDeviceStore, mobileAccess, upstreamLoginUrl, webSocketPaths, blockedUpgradePaths, void 0, clientModulePreferences, (entry) => {
			logger.warn("auth failure %s", JSON.stringify(entry));
		}, (entry) => {
			logger.warn("http failure %s", JSON.stringify(entry));
		}, sharedAccess);
		candidate.setDynamicPublicEntries(currentHostEntryOrigins);
		await candidate.start();
		return candidate;
	};
	/**
	* Gateway factory for the FRP provider.
	*
	* The public-CA entry keeps the ordinary Caddy-fronted remote gateway. The
	* self-signed entry terminates TLS inside the gateway, so it first materializes
	* a leaf the pairing CA signed for the public IPv4 and then binds the ingress
	* configuration that keeps that CA pinned.
	*/
	const createFrpGateway = async (publicOrigin, settings) => {
		if (!isFrpSelfSignedIngress(settings)) return createRemoteGateway(publicOrigin);
		const ingress = await ensureFrpIngressCertificate(settings, remoteDeviceFile, Date.now(), void 0, stateDirectory);
		const candidate = new MobileAccessGateway(frpIngressGatewayConfig(template, settings, remoteDeviceFile, ingress), sharedDeviceStore, mobileAccess, upstreamLoginUrl, webSocketPaths, blockedUpgradePaths, void 0, clientModulePreferences, (entry) => {
			logger.warn("auth failure %s", JSON.stringify(entry));
		}, (entry) => {
			logger.warn("http failure %s", JSON.stringify(entry));
		}, sharedAccess);
		candidate.setDynamicPublicEntries(currentHostEntryOrigins);
		try {
			await candidate.start();
		} catch (error) {
			await candidate.close();
			throw error;
		}
		return candidate;
	};
	const createOriginGateway = async (settings) => {
		const candidate = new MobileAccessGateway(originGatewayConfig(template, settings, remoteDeviceFile, remoteInstanceId, settings.listenPort, instanceId), sharedDeviceStore, mobileAccess, upstreamLoginUrl, webSocketPaths, blockedUpgradePaths, void 0, clientModulePreferences, (entry) => {
			logger.warn("auth failure %s", JSON.stringify(entry));
		}, (entry) => {
			logger.warn("http failure %s", JSON.stringify(entry));
		}, sharedAccess);
		candidate.setDynamicPublicEntries(currentHostEntryOrigins);
		try {
			await candidate.start();
		} catch (error) {
			await candidate.close();
			throw error;
		}
		return candidate;
	};
	const tailscaleStore = new JsonMobileAccessControlStore(join(remoteDirectory, "control.json"), false);
	const cpolarStore = new JsonMobileAccessControlStore(join(remoteDirectory, "cpolar", "control.json"), false);
	const cloudflaredStore = new JsonMobileAccessControlStore(join(remoteDirectory, "cloudflared", "control.json"), false);
	const frpStore = new JsonMobileAccessControlStore(join(remoteDirectory, "frp", "control.json"), false);
	const originStore = new JsonMobileAccessControlStore(join(remoteDirectory, "origin", "control.json"), false);
	const caddyController = new CaddyController({
		store: createVolatileRemoteControlStore(),
		component: caddyComponent,
		config: caddyConfig,
		instanceId: remoteInstanceId,
		createGateway: (settings) => createRemoteGateway(settings.publicOrigin)
	});
	const originController = new ManagedOriginController({
		store: originStore,
		modeStore: new JsonOriginModeStore(join(remoteDirectory, "origin", "upstream.json")),
		external: new OriginController({
			store: createVolatileRemoteControlStore(),
			config: originConfig,
			createGateway: createOriginGateway
		}),
		managed: caddyController
	});
	const remoteControllers = {
		tailscale: new FunnelController({
			store: tailscaleStore,
			executable: funnelExecutable(import.meta.url),
			stateDirectory: join(remoteDirectory, "tailscale"),
			ownedRoot: stateDirectory,
			hostname: `dsh-${instanceId.slice(0, 12)}`,
			createGateway: createRemoteGateway
		}),
		cpolar: new CpolarController({
			store: cpolarStore,
			executable: cpolarComponent.executable,
			configFile: cpolarComponent.configFile,
			...config.cpolarSubdomain === void 0 ? {} : { subdomain: config.cpolarSubdomain },
			...config.cpolarRegion === void 0 ? {} : { region: config.cpolarRegion },
			createGateway: createRemoteGateway
		}),
		cloudflared: new CloudflaredController({
			store: cloudflaredStore,
			executable: cloudflaredComponent.executable,
			tunnel: cloudflaredTunnel,
			createGateway: createRemoteGateway
		}),
		frp: new FrpController({
			store: frpStore,
			executable: frpComponent.executable,
			config: frpConfig,
			instanceId: remoteInstanceId,
			createGateway: createFrpGateway,
			/**
			* Hand the start-up self-check the CA the app itself pins.
			*
			* Only this module knows where the ingress material lives, so the anchor is
			* read here from the ingress directory instead of being guessed downstream.
			*/
			autoReconnect: () => connectPolicy.autoReconnect,
			resolveDiscoveryTrustAnchor: (settings) => readFrpIngressTrustAnchor(settings, remoteDeviceFile, stateDirectory),
			maintainIngressCertificate: async (settings, gateway) => {
				await ensureFrpIngressCertificate(settings, remoteDeviceFile, Date.now(), gateway.config.pairingCaFingerprint ?? gateway.config.instanceId, stateDirectory);
				await gateway.refreshProvidedTls();
			}
		}),
		origin: originController
	};
	const remoteProviders = new RemoteProviderCoordinator(initialRemoteProvider, remoteControllers, remoteProviderStore);
	const remoteController = () => remoteProviders.controller();
	/**
	* 汇总当前所有可用入口。
	*
	* 只包含已经 ready 的通道：`starting`/`connecting` 阶段的地址此刻连不上，
	* 提前登记会让手机在错误地址上超时，反而像“远程入口不可用”。
	*/
	const hostEntryTable = () => {
		const lanOrigins = [];
		if (lanGateway !== void 0) try {
			lanOrigins.push(lanGateway.address().origin);
		} catch {}
		const providers = {};
		for (const provider of REMOTE_PROVIDERS) try {
			const status = remoteControllers[provider].status();
			providers[provider] = {
				enabled: status.enabled === true,
				state: String(status.state ?? "off"),
				...status.origin === void 0 ? {} : { origin: status.origin }
			};
		} catch {}
		return collectHostEntries({
			lan: lanOrigins,
			providers
		});
	};
	hostEntryTableSource = hostEntryTable;
	/** Push the entry table into every listener that is live right now. */
	const publishHostEntries = () => {
		const entries = hostEntryTable();
		const origins = hostEntryOrigins(entries);
		for (const gateway of [p2pGateway, lanGateway]) try {
			gateway?.setPublicEntries(origins);
		} catch {}
		for (const provider of REMOTE_PROVIDERS) try {
			remoteControllers[provider].gateway()?.setPublicEntries(origins);
		} catch {}
		return entries;
	};
	const syncHostRemoteAccess = () => {
		try {
			const status = remoteController().status();
			const enabled = status.enabled === true;
			metasteerAccount.setRemoteAccess({
				authorized: enabled,
				ready: enabled && String(status.state ?? "") === "ready",
				provider: remoteProviders.selected
			});
		} catch {}
		try {
			publishHostEntries();
		} catch {}
	};
	syncHostRemoteAccess();
	for (const provider of REMOTE_PROVIDERS) {
		const controller = remoteControllers[provider];
		taskEventHub.add({ broadcastTaskEvent: (event) => {
			controller.gateway()?.broadcastTaskEvent(event);
		} });
	}
	const deviceRefreshTimer = setInterval(() => {
		syncHostRemoteAccess();
		p2pGateway?.reloadDevices().catch(() => void 0);
		lanGateway?.reloadDevices().catch(() => void 0);
		try {
			remoteController().gateway()?.reloadDevices().catch(() => void 0);
		} catch {}
	}, 6e3);
	deviceRefreshTimer.unref?.();
	const remotePayload = () => ({
		...remoteControlPayload(remoteProviders.selected, remoteController().status(), remoteController().gateway(), {
			tailscale: remoteControllers.tailscale.status(),
			cpolar: remoteControllers.cpolar.status(),
			cloudflared: remoteControllers.cloudflared.status(),
			frp: remoteControllers.frp.status(),
			origin: remoteControllers.origin.status()
		}, cpolarComponent.status(), cloudflaredComponent.status(), cloudflaredTunnel.status(), frpComponent.status(), frpConfig.status(), originConfig.status(), caddyComponent.status()),
		originMode: originController.mode(),
		caddyConfiguration: caddyConfig.status(),
		caddyState: caddyController.status()
	});
	const lanPayload = () => {
		const gatewayAddress = lanGateway?.address();
		const port = gatewayAddress?.port;
		const primaryOrigin = gatewayAddress?.origin;
		const localOrigin = port === void 0 ? void 0 : `https://127.0.0.1:${String(port)}`;
		let lanOrigin;
		if (primaryOrigin !== void 0) try {
			const host = new URL(primaryOrigin).hostname;
			if (host !== "127.0.0.1" && host !== "localhost" && host !== "0.0.0.0" && host !== "[::1]") lanOrigin = primaryOrigin;
			else if (loaded.kind === "managed" && port !== void 0) lanOrigin = `https://${selectLanNetwork(void 0, loaded.setup.networkInterface).address}:${String(port)}`;
		} catch {}
		return {
			...loaded.kind === "unconfigured" ? {
				configured: preparedLanSetup !== void 0,
				restartRequired: preparedLanSetup !== void 0
			} : {},
			running: lanController.isRunning(),
			...primaryOrigin === void 0 ? {} : { origin: primaryOrigin },
			...localOrigin === void 0 ? {} : { localOrigin },
			...lanOrigin === void 0 ? {} : { lanOrigin },
			...preparedLanSetup === void 0 ? {} : { pendingOrigin: preparedLanSetup.origin },
			...lanGateway === void 0 ? {} : { extensions: lanGateway.extensionStatus() }
		};
	};
	lanSnapshot = lanPayload;
	const lanSetupPayload = async () => {
		if (loaded.kind !== "unconfigured" || preparedLanSetup !== void 0) return lanPayload();
		const networks = availableLanNetworks();
		const preferred = await preferredLanInterfaceNames();
		let recommendedAddress;
		try {
			recommendedAddress = selectLanNetwork(void 0, void 0, void 0, preferred).address;
		} catch {}
		return {
			...lanPayload(),
			networks: networks.map((network) => ({
				name: network.name,
				address: network.address,
				cidr: network.cidr,
				recommended: network.address === recommendedAddress
			})),
			listenPort: DEFAULT_LISTEN_PORT,
			windowsFirewall: process.platform === "win32"
		};
	};
	const trustedNetworksPayload = async () => {
		if (loaded.kind !== "managed") return { supported: false };
		return {
			supported: true,
			extraAllowedCidrs: parseManagedSetup(JSON.parse(await readFile(loaded.setupFile, "utf8"))).extraAllowedCidrs ?? [],
			restartRequired: trustedNetworksRestartRequired,
			windowsFirewall: process.platform === "win32"
		};
	};
	const diagnosticsPayload = async () => {
		let interfaceName;
		let networkError;
		if (loaded.kind === "managed") try {
			interfaceName = selectLanNetwork(void 0, loaded.setup.networkInterface).name;
		} catch {
			networkError = "network_interface_unavailable";
		}
		const remote = remoteController().status();
		const frpOrigin = remote.origin;
		const frpSettings = remoteProviders.selected === "frp" ? frpConfig.settings() : void 0;
		const frpGateway = remoteControllers.frp.gateway();
		const pinnedFrpProbe = frpSettings !== void 0 && isFrpSelfSignedIngress(frpSettings) && frpGateway !== void 0 && frpOrigin !== void 0 ? async () => {
			try {
				const trustAnchorPem = await readFrpIngressTrustAnchor(frpSettings, remoteDeviceFile, stateDirectory);
				if (trustAnchorPem === void 0) return { state: "unreachable" };
				const started = performance.now();
				return await defaultProbeDiscovery({
					origin: frpOrigin,
					trustAnchorPem
				}, frpGateway.config.instanceId, AbortSignal.timeout(5500)) ? {
					state: "ready",
					latencyMs: Math.max(0, Math.round(performance.now() - started))
				} : { state: "unreachable" };
			} catch {
				return { state: "unreachable" };
			}
		} : void 0;
		const accountView = await metasteerAccount.status().catch(() => void 0);
		let indexInjections;
		try {
			indexInjections = ctx.webServer.collectIndexInjections();
		} catch {
			indexInjections = void 0;
		}
		return collectConnectionDiagnostics({
			dshVersion,
			...indexInjections === void 0 ? {} : { competingRemoteChannelBoot: hasCompetingRemoteChannelBoot(indexInjections) },
			lan: {
				configured: loaded.kind !== "unconfigured" || preparedLanSetup !== void 0,
				running: lanController.isRunning(),
				...lanGateway === void 0 ? {} : {
					origin: lanGateway.address().origin,
					port: lanGateway.address().port
				},
				...loaded.kind === "managed" ? {
					configuredInterface: loaded.setup.networkInterface,
					port: loaded.setup.listenPort
				} : {},
				...interfaceName === void 0 ? {} : { interfaceName },
				...networkError === void 0 ? {} : { networkError }
			},
			remote: {
				provider: remoteProviders.selected,
				running: remote.enabled,
				state: remote.state,
				...remote.origin === void 0 ? {} : { origin: remote.origin },
				...remote.errorCode === void 0 ? {} : { errorCode: remote.errorCode }
			},
			...accountView === void 0 ? {} : { account: {
				status: accountView.status,
				hostOnline: accountView.hostOnline,
				sessions: accountView.connection?.sessions ?? 0,
				relaySessions: accountView.connection?.relaySessions ?? 0
			} }
		}, pinnedFrpProbe === void 0 ? {} : { remote: pinnedFrpProbe });
	};
	const authenticateDesktopAdmin = (request) => {
		if (request.headers["x-dsh-mobile-desktop-admin"] === "dsh-app://app") return true;
		const connection = ctx.connection;
		return typeof connection?.requestRejection === "function" && connection.requestRejection(request) === void 0;
	};
	const adminRoute = {
		kind: "prefix",
		path: LOCAL_ADMIN_PREFIX,
		handler: async (request, response) => {
			try {
				const target = parseRequestTarget(request.url);
				assertLocalAdminTrust(request, request.method === "POST", () => authenticateDesktopAdmin(request));
				if (adminClosing) throw new HttpError(503, "unavailable");
				if (target.search !== "") throw new HttpError(400, "bad_request");
				const lanControl = target.decodedPathname === `/api/mobile-access/control` || target.decodedPathname === `/api/mobile-access/lan/control`;
				if (request.method === "GET" && lanControl) {
					sendJson(response, 200, lanPayload(), false);
					return;
				}
				if (request.method === "GET" && target.decodedPathname === `/api/mobile-access/lan/setup`) {
					sendJson(response, 200, await lanSetupPayload(), false);
					return;
				}
				if (target.decodedPathname === `/api/mobile-access/client-modules`) {
					const gateway = lanGateway ?? remoteController().gateway();
					if (gateway === void 0) throw new HttpError(409, "mobile_access_not_running");
					const operation = new AbortController();
					const abort = () => {
						operation.abort();
					};
					response.once("close", abort);
					try {
						if (request.method === "GET") {
							sendJson(response, 200, await gateway.describeClientModules(void 0, operation.signal), false);
							return;
						}
						if (request.method !== "POST") throw new HttpError(405, "method_not_allowed");
						const body = await readJsonObject(request, template.maxBodyBytes);
						if (Object.keys(body).length !== 1 || Object.keys(body).some((key) => key !== "reset" && key !== "excludedClientModules")) throw new HttpError(400, "bad_request");
						sendJson(response, 200, body.reset === true ? await gateway.resetClientModules(void 0, operation.signal) : await gateway.configureClientModules(body.excludedClientModules, void 0, operation.signal), false);
					} catch (error) {
						if (!(error instanceof ClientModuleConflictError)) throw error;
						sendJson(response, 409, {
							error: "excluded_client_modules_invalid",
							detail: error.detail
						}, false);
					} finally {
						response.removeListener("close", abort);
						operation.abort();
					}
					return;
				}
				if (target.decodedPathname === `/api/mobile-access/lan/trusted-networks`) {
					if (request.method === "GET") {
						sendJson(response, 200, await trustedNetworksPayload(), false);
						return;
					}
					if (request.method !== "POST") throw new HttpError(405, "method_not_allowed");
					if (loaded.kind !== "managed") throw new HttpError(409, "lan_trusted_networks_unavailable");
					const body = await readJsonObject(request, 4096);
					let values;
					try {
						values = parseAdditionalTrustedNetworks(body.extraAllowedCidrs);
					} catch {
						throw new HttpError(400, "lan_trusted_networks_invalid");
					}
					const write = trustedNetworksWrite.then(async () => {
						if (adminClosing) throw new HttpError(503, "unavailable");
						await saveManagedTrustedNetworks(loaded.setupFile, values);
						trustedNetworksRestartRequired = true;
					});
					trustedNetworksWrite = write.catch(() => void 0);
					await write;
					sendJson(response, 200, await trustedNetworksPayload(), false);
					return;
				}
				if (request.method === "GET" && target.decodedPathname === `/api/mobile-access/diagnostics`) {
					sendJson(response, 200, await diagnosticsPayload(), false);
					return;
				}
				if (request.method === "GET" && target.decodedPathname === `/api/mobile-access/release`) {
					sendJson(response, 200, await releaseManager.status(), false);
					return;
				}
				if (request.method === "GET" && target.decodedPathname === `/api/mobile-access/extensions/hosts`) {
					sendJson(response, 200, mobileAccess.hostStatus(), false);
					return;
				}
				if (request.method === "POST" && target.decodedPathname === `/api/mobile-access/extensions/recover`) {
					const body = await readJsonObject(request, 4096);
					if (typeof body.id !== "string" || body.confirm !== true) throw new HttpError(400, "bad_request");
					await mobileAccess.recoverExtension(body.id);
					sendJson(response, 200, mobileAccess.hostStatus(), false);
					return;
				}
				if (request.method === "POST" && target.decodedPathname === `/api/mobile-access/release/update`) {
					await readJsonObject(request, 4096);
					sendJson(response, 200, await releaseManager.update(), false);
					return;
				}
				if (request.method === "POST" && lanControl) {
					const body = await readJsonObject(request, 4096);
					if (typeof body.running !== "boolean") throw new HttpError(400, "bad_request");
					if (body.running && loaded.kind === "unconfigured") throw new HttpError(409, preparedLanSetup === void 0 ? "lan_setup_required" : "lan_setup_restart_required");
					await lanController.setRunning(body.running);
					sendJson(response, 200, lanPayload(), false);
					return;
				}
				if (request.method === "POST" && target.decodedPathname === `/api/mobile-access/lan/setup`) {
					const body = await readJsonObject(request, 4096);
					if (loaded.kind !== "unconfigured") throw new HttpError(409, "lan_setup_already_configured");
					if (preparedLanSetup !== void 0) {
						sendJson(response, 200, await lanSetupPayload(), false);
						return;
					}
					if (body.confirm !== true || typeof body.address !== "string") throw new HttpError(400, "bad_request");
					const network = availableLanNetworks().find((candidate) => candidate.address === body.address);
					if (network === void 0) throw new HttpError(409, "lan_setup_network_unavailable");
					try {
						preparedLanSetup = await prepareManagedLanSetup({
							setupFile: loaded.setupFile,
							controlFile: lanControlFile,
							network,
							listenPort: DEFAULT_LISTEN_PORT,
							dshPort: ctx.webServer.port,
							configureFirewall: body.configureFirewall !== false
						});
					} catch (error) {
						logger.error("managed LAN setup failed: %s", error instanceof Error ? error.stack ?? error.message : String(error));
						throw new HttpError(409, "lan_setup_failed");
					}
					sendJson(response, 200, await lanSetupPayload(), false);
					return;
				}
				if (target.decodedPathname === `/api/mobile-access/metasteer/status` && request.method === "GET") {
					sendJson(response, 200, await accountViewWithQr(await metasteerAccount.status()), false);
					return;
				}
				if (target.decodedPathname === `/api/mobile-access/metasteer/start` && request.method === "POST") {
					await readJsonObject(request, 4096);
					try {
						sendJson(response, 200, await accountViewWithQr(await metasteerAccount.start()), false);
					} catch (error) {
						if (error instanceof MetasteerAccountError) throw new HttpError(error.status >= 400 && error.status <= 599 ? error.status : 400, error.code);
						throw error;
					}
					return;
				}
				if (target.decodedPathname === `/api/mobile-access/metasteer/poll` && request.method === "POST") {
					try {
						sendJson(response, 200, await accountViewWithQr(await metasteerAccount.poll()), false);
					} catch (error) {
						if (error instanceof MetasteerAccountError) throw new HttpError(error.status >= 400 && error.status <= 599 ? error.status : 400, error.code);
						throw error;
					}
					return;
				}
				if (target.decodedPathname === `/api/mobile-access/metasteer/cancel` && request.method === "POST") {
					await readJsonObject(request, 1024);
					sendJson(response, 200, await metasteerAccount.cancel(), false);
					return;
				}
				if (target.decodedPathname === `/api/mobile-access/metasteer/logout` && request.method === "POST") {
					await readJsonObject(request, 1024);
					sendJson(response, 200, await metasteerAccount.logout(), false);
					return;
				}
				if (target.decodedPathname === `/api/mobile-access/metasteer/server` && request.method === "GET") {
					const [probes, ca] = await Promise.all([probeAccountEndpoints(stateDirectory, metasteerAccountServerUrls(), { force: true }), listAccountCa(stateDirectory)]);
					sendJson(response, 200, {
						endpoints: probes.map((probe) => ({
							phoneReachable: probe.phoneReachable,
							reachable: probe.reachable,
							...probe.latencyMs === void 0 ? {} : { latencyMs: probe.latencyMs },
							...probe.detail === void 0 ? {} : { detail: probe.detail },
							...probe.tlsTrusted === void 0 ? {} : { tlsTrusted: probe.tlsTrusted }
						})),
						ca: ca.map((entry) => ({
							id: entry.id,
							label: entry.label,
							fingerprint: entry.fingerprint,
							createdAt: entry.createdAt
						}))
					}, false);
					return;
				}
				if (target.decodedPathname === `/api/mobile-access/metasteer/server/ca` && request.method === "POST") {
					const body = await readJsonObject(request, 32768);
					if (typeof body.pem !== "string") throw new HttpError(400, "bad_request");
					try {
						const entry = await importAccountCa(stateDirectory, body.pem, typeof body.label === "string" ? body.label : void 0);
						clearAccountProbeCache();
						sendJson(response, 200, {
							id: entry.id,
							label: entry.label,
							fingerprint: entry.fingerprint,
							createdAt: entry.createdAt
						}, false);
					} catch (error) {
						if (error instanceof Error && error.message === "account_ca_invalid") throw new HttpError(400, "account_ca_invalid");
						throw error;
					}
					return;
				}
				if (target.decodedPathname === `/api/mobile-access/metasteer/server/ca/remove` && request.method === "POST") {
					const body = await readJsonObject(request, 4096);
					if (typeof body.id !== "string") throw new HttpError(400, "bad_request");
					const removed = await removeAccountCa(stateDirectory, body.id);
					clearAccountProbeCache();
					sendJson(response, 200, { removed }, false);
					return;
				}
				if (target.decodedPathname === `/api/mobile-access/connect/policy` && request.method === "GET") {
					sendJson(response, 200, connectPolicy, false);
					return;
				}
				if (target.decodedPathname === `/api/mobile-access/connect/policy` && request.method === "POST") {
					const body = await readJsonObject(request, 4096);
					if (body.preferLan !== void 0 && typeof body.preferLan !== "boolean") throw new HttpError(400, "bad_request");
					if (body.autoReconnect !== void 0 && typeof body.autoReconnect !== "boolean") throw new HttpError(400, "bad_request");
					connectPolicy = await writeConnectPolicy(stateDirectory, {
						...typeof body.preferLan === "boolean" ? { preferLan: body.preferLan } : {},
						...typeof body.autoReconnect === "boolean" ? { autoReconnect: body.autoReconnect } : {}
					});
					sendJson(response, 200, connectPolicy, false);
					return;
				}
				if (request.method === "GET" && target.decodedPathname === `/api/mobile-access/remote/control`) {
					sendJson(response, 200, remotePayload(), false);
					return;
				}
				if (request.method === "POST" && target.decodedPathname === `/api/mobile-access/remote/provider`) {
					const body = await readJsonObject(request, 4096);
					if (body.provider !== "tailscale" && body.provider !== "cpolar" && body.provider !== "cloudflared" && body.provider !== "frp" && body.provider !== "origin") throw new HttpError(400, "bad_request");
					await remoteProviders.select(body.provider);
					sendJson(response, 200, remotePayload(), false);
					return;
				}
				if (request.method === "POST" && target.decodedPathname === `/api/mobile-access/remote/origin/configure`) {
					const body = await readJsonObject(request, 8192);
					await remoteProviders.mutate(async () => {
						await originConfig.configure(body);
						if (remoteControllers.origin.status().enabled) await remoteControllers.origin.reconnect();
					});
					sendJson(response, 200, remotePayload(), false);
					return;
				}
				if (request.method === "POST" && target.decodedPathname === `/api/mobile-access/remote/origin/purge`) {
					if ((await readJsonObject(request, 4096)).confirm !== true) throw new HttpError(400, "bad_request");
					await remoteProviders.mutate(async () => {
						await remoteControllers.origin.setEnabled(false);
						await originConfig.purge();
					});
					sendJson(response, 200, remotePayload(), false);
					return;
				}
				if (request.method === "POST" && target.decodedPathname === `/api/mobile-access/remote/cpolar/component/install`) {
					if ((await readJsonObject(request, 4096)).confirm !== true) throw new HttpError(400, "bad_request");
					logger.info("cpolar component install started");
					try {
						await remoteProviders.mutate(async () => cpolarComponent.install());
						logger.info("cpolar component install completed");
					} catch (error) {
						const cause = error instanceof Error && error.cause instanceof Error ? error.cause : void 0;
						logger.error("cpolar component install failed: %s%s", error instanceof Error ? error.stack ?? error.message : String(error), cause === void 0 ? "" : `; cause: ${cause.message}`);
						throw error;
					}
					sendJson(response, 200, remotePayload(), false);
					return;
				}
				if (request.method === "POST" && target.decodedPathname === `/api/mobile-access/remote/cpolar/configure`) {
					const body = await readJsonObject(request, 4096);
					await remoteProviders.mutate(async () => cpolarComponent.configure(body.authtoken));
					sendJson(response, 200, remotePayload(), false);
					return;
				}
				if (request.method === "POST" && target.decodedPathname === `/api/mobile-access/remote/cpolar/component/purge`) {
					if ((await readJsonObject(request, 4096)).confirm !== true) throw new HttpError(400, "bad_request");
					await remoteProviders.mutate(async () => {
						await remoteControllers.cpolar.setEnabled(false);
						await cpolarComponent.purge();
					});
					sendJson(response, 200, remotePayload(), false);
					return;
				}
				if (request.method === "POST" && target.decodedPathname === `/api/mobile-access/remote/cloudflared/component/install`) {
					if ((await readJsonObject(request, 4096)).confirm !== true) throw new HttpError(400, "bad_request");
					logger.info("cloudflared component install started");
					try {
						await remoteProviders.mutate(async () => cloudflaredComponent.install());
						logger.info("cloudflared component install completed");
					} catch (error) {
						logger.error("cloudflared component install failed: %s", error instanceof Error ? error.stack ?? error.message : String(error));
						throw error;
					}
					sendJson(response, 200, remotePayload(), false);
					return;
				}
				if (request.method === "POST" && target.decodedPathname === `/api/mobile-access/remote/cloudflared/component/purge`) {
					if ((await readJsonObject(request, 4096)).confirm !== true) throw new HttpError(400, "bad_request");
					await remoteProviders.mutate(async () => {
						await remoteControllers.cloudflared.setEnabled(false);
						await cloudflaredComponent.purge();
					});
					sendJson(response, 200, remotePayload(), false);
					return;
				}
				if (request.method === "POST" && target.decodedPathname === `/api/mobile-access/remote/caddy/component/install`) {
					if ((await readJsonObject(request, 4096)).confirm !== true) throw new HttpError(400, "bad_request");
					logger.info("caddy component install started");
					try {
						await remoteProviders.mutate(async () => caddyComponent.install());
						logger.info("caddy component install completed");
					} catch (error) {
						logger.error("caddy component install failed: %s", error instanceof Error ? error.stack ?? error.message : String(error));
						throw error;
					}
					sendJson(response, 200, remotePayload(), false);
					return;
				}
				if (request.method === "POST" && target.decodedPathname === `/api/mobile-access/remote/caddy/settings`) {
					const body = await readJsonObject(request, 8192);
					if (body.connect !== void 0 && typeof body.connect !== "boolean") throw new HttpError(400, "bad_request");
					const configure = async () => {
						if (body.connect === true && !caddyComponent.status().installed) throw new HttpError(409, "caddy_component_unavailable");
						await caddyConfig.configure(body.settings, {
							secretId: body.secretId ?? "",
							secretKey: body.secretKey ?? ""
						});
						if (body.connect === true) {
							await originController.setEnabled(false);
							await originController.selectMode("managed");
							await originController.reconnect();
						} else if (originController.mode() === "managed" && originController.status().enabled) await originController.reconnect();
					};
					if (body.connect === true) await remoteProviders.mutateSelected("origin", configure);
					else await remoteProviders.mutate(configure);
					sendJson(response, 200, remotePayload(), false);
					return;
				}
				if (request.method === "POST" && target.decodedPathname === `/api/mobile-access/remote/origin/mode`) {
					const body = await readJsonObject(request, 4096);
					if (body.mode !== "external" && body.mode !== "managed") throw new HttpError(400, "bad_request");
					const mode = body.mode;
					if (mode === "managed" && !caddyComponent.status().installed) throw new HttpError(409, "caddy_component_unavailable");
					await remoteProviders.mutate(async () => {
						await originController.selectMode(mode);
					});
					sendJson(response, 200, remotePayload(), false);
					return;
				}
				if (request.method === "POST" && target.decodedPathname === `/api/mobile-access/remote/caddy/component/purge`) {
					if ((await readJsonObject(request, 4096)).confirm !== true) throw new HttpError(400, "bad_request");
					await remoteProviders.mutate(async () => {
						if (originController.mode() === "managed") {
							await originController.setEnabled(false);
							await originController.selectMode("external");
						}
						await caddyComponent.purge();
						await caddyConfig.purge();
					});
					sendJson(response, 200, remotePayload(), false);
					return;
				}
				if (request.method === "POST" && target.decodedPathname === `/api/mobile-access/remote/cloudflared/tunnel`) {
					const body = await readJsonObject(request, 8192);
					await remoteProviders.mutate(async () => {
						await cloudflaredTunnel.configure(mergeSavedCloudflaredTunnelSettings(body, cloudflaredTunnel.settings()));
						if (remoteControllers.cloudflared.status().enabled) await remoteControllers.cloudflared.reconnect();
					});
					sendJson(response, 200, remotePayload(), false);
					return;
				}
				if (request.method === "POST" && target.decodedPathname === `/api/mobile-access/remote/cloudflared/tunnel/purge`) {
					if ((await readJsonObject(request, 4096)).confirm !== true) throw new HttpError(400, "bad_request");
					await remoteProviders.mutate(async () => {
						await remoteControllers.cloudflared.setEnabled(false);
						await cloudflaredTunnel.purge();
					});
					sendJson(response, 200, remotePayload(), false);
					return;
				}
				if (request.method === "POST" && target.decodedPathname === `/api/mobile-access/remote/frp/component/install`) {
					if ((await readJsonObject(request, 4096)).confirm !== true) throw new HttpError(400, "bad_request");
					logger.info("frpc component install started");
					try {
						await remoteProviders.mutate(async () => frpComponent.install());
						logger.info("frpc component install completed");
					} catch (error) {
						logger.error("frpc component install failed: %s", error instanceof Error ? error.stack ?? error.message : String(error));
						throw error;
					}
					sendJson(response, 200, remotePayload(), false);
					return;
				}
				if (request.method === "GET" && target.decodedPathname === `/api/mobile-access/remote/frp/logs`) {
					sendJson(response, 200, { logs: remoteControllers.frp.logs() }, false);
					return;
				}
				if (request.method === "POST" && target.decodedPathname === `/api/mobile-access/remote/frp/configure`) {
					const body = await readJsonObject(request, 4096);
					await remoteProviders.mutate(async () => {
						await frpConfig.configure(body.__simple === true ? buildSimpleFrpSettings(body) : body);
						if (remoteControllers.frp.status().enabled) await remoteControllers.frp.reconnect();
					});
					sendJson(response, 200, remotePayload(), false);
					return;
				}
				if (request.method === "POST" && target.decodedPathname === `/api/mobile-access/remote/frp/attach-plan`) {
					const settings = mergeSavedFrpSettings(await readJsonObject(request, 8192), frpConfig.settings());
					const options = {
						configFile: frpConfig.runtimeConfigFile,
						proxyName: frpConfig.proxyName
					};
					logger.info("frp attach plan requested mode=%s entryTls=%s vhostHttpPort=%d", settings.mode ?? "deploy", settings.entryTls ?? "public-ip-cert", resolveFrpVhostHttpPort(settings));
					sendJson(response, 200, {
						...remotePayload(),
						frpAttachPlan: createFrpAttachPlan(settings, options),
						frpAttachTemplate: createFrpAttachTemplate(settings, options)
					}, false);
					return;
				}
				if (request.method === "GET" && target.decodedPathname === `/api/mobile-access/remote/frp/self-check`) {
					const settings = frpConfig.settings();
					if (settings === void 0) throw new HttpError(409, "frp_config_missing");
					const check = await frpIngressSelfCheck(settings, remoteDeviceFile, stateDirectory);
					const entry = resolveFrpEntryProbe(settings);
					const [frpsReachable, entryReachable] = await Promise.all([probeTcpReachable(settings.serverAddress, settings.serverPort), probeTcpReachable(entry.host, entry.port)]);
					sendJson(response, 200, {
						...remotePayload(),
						frpSelfCheck: {
							...check,
							frpsReachable,
							entryReachable,
							frpc: remoteController().status(),
							component: frpComponent.status()
						}
					}, false);
					return;
				}
				if (request.method === "GET" && target.decodedPathname === `/api/mobile-access/remote/websocket-paths`) {
					sendJson(response, 200, { paths: webSocketPaths.list() }, false);
					return;
				}
				if (request.method === "GET" && target.decodedPathname === `/api/mobile-access/remote/websocket-paths/blocked`) {
					sendJson(response, 200, { blocked: blockedUpgradePaths.report() }, false);
					return;
				}
				if (request.method === "POST" && target.decodedPathname === `/api/mobile-access/remote/websocket-paths`) {
					const body = await readJsonObject(request, 4096);
					if (!Array.isArray(body.paths)) throw new HttpError(400, "bad_request");
					const paths = await webSocketPaths.replace(body.paths);
					logger.info("websocket upgrade paths updated count=%d paths=%o", paths.length, paths);
					sendJson(response, 200, { paths }, false);
					return;
				}
				if (request.method === "POST" && target.decodedPathname === `/api/mobile-access/remote/frp/vps/host-keys`) {
					const body = await readJsonObject(request, 8192);
					const serverAddress = typeof body.serverAddress === "string" ? body.serverAddress : "";
					logger.info("vps host keys requested host=%s sshUser=%s sshPort=%d", serverAddress, String(body.sshUser), Number(body.sshPort));
					const hostKeys = await fetchVpsHostKeys(serverAddress, {
						sshUser: body.sshUser,
						sshPort: body.sshPort,
						...body.sshKeyPath === void 0 || body.sshKeyPath === "" ? {} : { sshKeyPath: body.sshKeyPath }
					}, { log(event, fields) {
						logger.info("vps host keys event=%s fields=%o", event, fields);
					} });
					for (const key of hostKeys) logger.info("vps host key host=%s type=%s fingerprint=%s", serverAddress, key.keyType, key.fingerprint);
					sendJson(response, 200, {
						...remotePayload(),
						vpsHostKeys: hostKeys
					}, false);
					return;
				}
				if (request.method === "POST" && target.decodedPathname === `/api/mobile-access/remote/frp/vps/deploy`) {
					const body = await readJsonObject(request, 8192);
					if (body.confirm !== true) throw new HttpError(400, "bad_request");
					logger.info("vps deploy requested host=%s port=%d sshUser=%s sshPort=%d keyProvided=%s fingerprints=%s", String(body.serverAddress), Number(body.serverPort), String(body.sshUser), Number(body.sshPort), body.sshKeyPath === void 0 ? "false" : "true", Array.isArray(body.hostFingerprints) ? String(body.hostFingerprints.length) : "none");
					const deployment = await remoteProviders.mutate(async () => {
						const settings = mergeSavedFrpSettings(body, frpConfig.settings());
						const result = await deployVps(settings, parseVpsDeploymentInput({
							sshUser: body.sshUser,
							sshPort: body.sshPort,
							...body.sshKeyPath === void 0 ? {} : { sshKeyPath: body.sshKeyPath },
							hostFingerprints: body.hostFingerprints
						}), { log(event, fields) {
							logger.info("vps deploy event=%s fields=%o", event, fields);
						} });
						await frpConfig.configure(settings);
						logger.info("vps deploy completed host=%s origin=%s checks=%d", settings.serverAddress, settings.publicOrigin, result.checks.length);
						return result;
					});
					sendJson(response, 200, {
						...remotePayload(),
						vpsDeployment: deployment
					}, false);
					return;
				}
				if (request.method === "POST" && target.decodedPathname === `/api/mobile-access/remote/frp/vps/uninstall-script`) {
					const body = await readJsonObject(request, 4096);
					const script = createVpsUninstallScript({
						serverPort: mergeSavedFrpTarget(body, frpConfig.settings()).serverPort,
						...body.certName === void 0 || body.certName === "" ? {} : { certName: body.certName }
					});
					sendJson(response, 200, {
						...remotePayload(),
						vpsUninstallScript: script
					}, false);
					return;
				}
				if (request.method === "POST" && target.decodedPathname === `/api/mobile-access/remote/frp/vps/uninstall`) {
					const body = await readJsonObject(request, 8192);
					if (body.confirm !== true) throw new HttpError(400, "bad_request");
					logger.info("vps uninstall requested host=%s sshUser=%s sshPort=%d", String(body.serverAddress), String(body.sshUser), Number(body.sshPort));
					const removal = await remoteProviders.mutate(async () => {
						const savedTarget = mergeSavedFrpTarget(body, frpConfig.settings());
						const result = await uninstallVps(savedTarget.serverAddress, {
							serverPort: savedTarget.serverPort,
							...body.certName === void 0 || body.certName === "" ? {} : { certName: body.certName }
						}, parseVpsDeploymentInput({
							sshUser: body.sshUser,
							sshPort: body.sshPort,
							...body.sshKeyPath === void 0 ? {} : { sshKeyPath: body.sshKeyPath },
							hostFingerprints: body.hostFingerprints
						}), { log(event, fields) {
							logger.info("vps uninstall event=%s fields=%o", event, fields);
						} });
						logger.info("vps uninstall completed host=%s checks=%d", result.serverAddress, result.checks.length);
						return result;
					});
					sendJson(response, 200, {
						...remotePayload(),
						vpsUninstall: removal
					}, false);
					return;
				}
				if (request.method === "POST" && target.decodedPathname === `/api/mobile-access/remote/frp/component/purge`) {
					if ((await readJsonObject(request, 4096)).confirm !== true) throw new HttpError(400, "bad_request");
					await remoteProviders.mutate(async () => {
						await remoteControllers.frp.setEnabled(false);
						await settleCleanupSteps([
							() => frpComponent.purge().then(() => void 0),
							() => frpConfig.purge().then(() => void 0),
							() => purgeFrpIngressCertificates(remoteDeviceFile, stateDirectory)
						]);
					});
					sendJson(response, 200, remotePayload(), false);
					return;
				}
				if (request.method === "POST" && target.decodedPathname === `/api/mobile-access/remote/control`) {
					const running = (await readJsonObject(request, 4096)).running;
					if (typeof running !== "boolean") throw new HttpError(400, "bad_request");
					if (running) {
						const selected = remoteProviders.selected;
						if (selected === "frp") {
							if (frpConfig.status().configured !== true) throw new HttpError(409, "remote_config_required");
							if (frpComponent.status().installed !== true) throw new HttpError(409, "frp_component_missing");
						} else if (selected === "cpolar") {
							if (cpolarComponent.status().installed !== true) throw new HttpError(409, "cpolar_component_missing");
							if (cpolarComponent.status().configured !== true) throw new HttpError(409, "cpolar_config_missing");
						} else if (selected === "cloudflared") {
							if (cloudflaredComponent.status().installed !== true) throw new HttpError(409, "cloudflared_component_missing");
						} else if (selected === "origin") {
							if (originController.mode() === "managed") {
								if (caddyComponent.status().installed !== true) throw new HttpError(409, "caddy_component_unavailable");
								if (caddyConfig.status().configured !== true) throw new HttpError(409, "origin_config_missing");
							} else if (originConfig.status().configured !== true) throw new HttpError(409, "origin_config_missing");
						}
					}
					await remoteProviders.mutate(async (controller) => controller.setEnabled(running));
					syncHostRemoteAccess();
					sendJson(response, 200, remotePayload(), false);
					return;
				}
				if (request.method === "POST" && target.decodedPathname === `/api/mobile-access/remote/reconnect`) {
					await readJsonObject(request, 4096);
					await remoteProviders.mutate(async (controller) => controller.reconnect());
					syncHostRemoteAccess();
					sendJson(response, 200, remotePayload(), false);
					return;
				}
				if (request.method === "POST" && target.decodedPathname === `/api/mobile-access/remote/reset`) {
					if ((await readJsonObject(request, 4096)).confirm !== true) throw new HttpError(400, "bad_request");
					await remoteProviders.mutate(async (controller) => {
						await controller.reset();
						await rm(remoteDeviceFile, { force: true });
					});
					sendJson(response, 200, remotePayload(), false);
					return;
				}
				if (target.decodedPathname.startsWith(`/api/mobile-access/remote/`)) {
					const active = remoteController().gateway();
					if (active === void 0) throw new HttpError(409, "gateway_stopped");
					await active.localAdminRoute(`${LOCAL_ADMIN_PREFIX}/remote`, authenticateDesktopAdmin).handler(request, response);
					return;
				}
				if (target.decodedPathname.startsWith(`/api/mobile-access/lan/`)) {
					const active = lanGateway;
					if (active === void 0) throw new HttpError(409, "gateway_stopped");
					await active.localAdminRoute(`${LOCAL_ADMIN_PREFIX}/lan`, authenticateDesktopAdmin).handler(request, response);
					return;
				}
				const active = lanGateway;
				if (active === void 0) throw new HttpError(409, "gateway_stopped");
				await active.localAdminRoute(LOCAL_ADMIN_PREFIX, authenticateDesktopAdmin).handler(request, response);
			} catch (error) {
				logger.warn("admin route %s %s denied origin=%s host=%s site=%s desktop=%s error=%s", request.method ?? "", request.url ?? "", String(request.headers.origin ?? ""), String(request.headers.host ?? ""), String(request.headers["sec-fetch-site"] ?? ""), String(authenticateDesktopAdmin(request)), String(error));
				const mapped = mapAdminError(error);
				if (response.headersSent) response.destroy();
				else sendFailure(response, mapped.status, mapped.code, false);
			}
		}
	};
	await ctx.effect(async () => {
		const unregister = ctx.webServer.register(adminRoute);
		const stopAdmin = () => {
			adminClosing = true;
			unregister();
		};
		const drainRemoteWork = async () => {
			const draining = remoteProviders.close();
			caddyController.cancelPendingStart();
			await settleCleanupSteps([() => caddyComponent.close(), () => draining]);
		};
		const disposeMobileCommand = ctx.commands.register({
			name: "yym",
			description: "定制手机界面或添加电脑能力",
			input: { hint: "<要做什么>" },
			handler: async ({ agent, rawInput }) => {
				const task = rawInput.trim();
				if (task === "") return {
					kind: "error",
					text: "请带上需求，例如：/yym 把手机端改成深色主题"
				};
				const hostStates = new Map(mobileAccess.hostStatus().hosts.map((host) => [host.id, host]));
				const guide = buildMobileGuide({
					directory: stateDirectory,
					hasCustomCss: await existsRegularFile(template.customCssFile),
					hasCustomJs: await existsRegularFile(template.customScriptFile),
					extensions: mobileAccess.manifest().map((entry) => {
						const host = hostStates.get(entry.id);
						return {
							id: entry.id,
							name: entry.name,
							version: entry.version,
							...host === void 0 ? {} : {
								executionMode: host.mode,
								executionState: host.state
							}
						};
					}),
					failedExtensionCount: mobileAccess.status().failed
				});
				agent.steer(createUserMessage({
					content: [{
						type: "text",
						text: `${guide}\n\n用户需求：${task}`
					}],
					source: {
						kind: "plugin:dsh-mobile",
						form: "notice",
						summary: boundContextSummary(`/yym ${task}`)
					}
				}));
				return {
					kind: "success",
					text: "已把需求交给 DSH 处理，改动会在手机端几秒内生效。"
				};
			}
		});
		try {
			await withTimeout(mobileAccess.startLocal(template.extensionsDir, ctx, { hostExecution: template.hostExecution }), 5e3, "startLocal");
			await withTimeout(lanController.initialize(), 5e3, "lanController.initialize");
			const stores = {
				tailscale: tailscaleStore,
				cpolar: cpolarStore,
				cloudflared: cloudflaredStore,
				frp: frpStore,
				origin: originStore
			};
			const prepared = await prepareDisabledRemoteProviders(remoteProviders.selected, stores);
			for (const provider of REMOTE_PROVIDERS) if (provider === remoteProviders.selected) await remoteControllers[provider].initialize();
			else await remoteControllers[provider].initialize(prepared.get(provider));
			const lanDiscovery = lanGateway?.discoveryStatus();
			if (lanDiscovery !== void 0 && !lanDiscovery.broadcast) logger.warn("broadcast discovery is unavailable (%s); mDNS is still published, so pair manually or free the UDP port", lanDiscovery.errorCode ?? "unknown_cause");
			if (lanDiscovery?.mobileAssetsErrorCode !== void 0) logger.warn("a bundled mobile asset is missing (%s); the phone frontend will serve without it", lanDiscovery.mobileAssetsErrorCode);
		} catch (error) {
			try {
				await settleCleanupSteps([
					stopAdmin,
					drainRemoteWork,
					() => trustedNetworksWrite,
					disposeMobileCommand,
					disposeTaskEvents,
					async () => {
						const failures = (await Promise.allSettled(Object.values(remoteControllers).map((controller) => controller.close()))).filter((result) => result.status === "rejected").map((result) => result.reason);
						if (failures.length > 0) throw new AggregateError(failures, "remote provider cleanup failed");
					},
					() => {
						clearInterval(deviceRefreshTimer);
						return p2pGateway?.close();
					},
					() => lanController.close(),
					() => metasteerAccount.close(),
					() => sharedAccess.close(),
					() => mobileAccess.stopLocal(),
					unregisterBuiltin
				]);
			} catch (cleanupError) {
				throw new AggregateError([error, cleanupError], "DSH Mobile initialization and cleanup failed");
			}
			throw error;
		}
		return async () => {
			await settleCleanupSteps([
				stopAdmin,
				drainRemoteWork,
				() => trustedNetworksWrite,
				disposeMobileCommand,
				disposeTaskEvents,
				async () => {
					const failures = (await Promise.allSettled(Object.values(remoteControllers).map((controller) => controller.close()))).filter((result) => result.status === "rejected").map((result) => result.reason);
					if (failures.length > 0) throw new AggregateError(failures, "remote provider cleanup failed");
				},
				async () => {
					clearInterval(deviceRefreshTimer);
					await p2pGateway?.close();
				},
				() => lanController.close(),
				() => metasteerAccount.close(),
				() => sharedAccess.close(),
				() => mobileAccess.stopLocal(),
				unregisterBuiltin
			]);
		};
	}, "dsh-mobile: independent LAN and selectable remote providers with /yym command");
}
/** Diagnostic wrapper: surface any activation-time failure with a stack trace. */
async function apply(ctx, config) {
	const started = Date.now();
	try {
		await applyImpl(ctx, config);
	} catch (error) {
		ctx.logger("dsh-mobile").error("apply failed after %d ms: %o", Date.now() - started, error);
		throw error;
	}
}
//#endregion
export { AUTH_PREFIX, AccessController, AccessError, BlockedUpgradePathLog, BoundedRateLimiter, CERT_EXPIRING_DAYS, CLOUDFLARED_COMPONENT_RELEASE, CLOUDFLARED_COMPONENT_RELEASES, CPOLAR_COMPONENT_RELEASE, CPOLAR_COMPONENT_RELEASES, CSRF_COOKIE, CSRF_HEADER, ClientModuleConflictError, ClientModulePreferenceStore, CloudflaredComponentManager, CloudflaredController, CloudflaredTunnelStore, Config, CpolarComponentManager, DEFAULT_ORIGIN_LISTEN_PORT, FRP_VHOST_HTTP_PORT as DEFAULT_VHOST_HTTP_PORT, FRP_VHOST_HTTP_PORT, DEVICE_COOKIE, EXTENSION_LIMITS, FRP_ATTACH_DISCOVERY_PATH, FRP_ATTACH_LOCAL_DECLARATION, FRP_ATTACH_SELF_SIGNED_DECLARATION, FRP_ATTACH_VPS_DECLARATION, FRP_CADDY_IMPORT_LINE, FRP_CADDY_SNIPPET_MARKER, FRP_CADDY_SNIPPET_PATH, FRP_COMPONENT_RELEASES, FRP_DEFAULT_PROXY_NAME, FRP_DEFAULT_PUBLIC_PORT, FRP_RESERVED_PORTS, FrpComponentManager, FrpConfigStore, FrpController, JsonDeviceStore, JsonMobileAccessControlStore, JsonRemoteProviderStore, LOCAL_ADMIN_PREFIX, MAX_BLOCKED_UPGRADE_PATHS, MAX_EXTRA_WEBSOCKET_PATHS, MAX_WEBSOCKET_PATH_LENGTH, MemoryDeviceStore, MetasteerAccountError, MetasteerAccountManager, MetasteerHostLink, MobileAccessGateway, MobileAccessGatewayController, MobileAccessService, MobileExtensionError, OriginConfigStore, OriginController, REMOTE_PROVIDERS, RequestTrustPolicy, SESSION_COOKIE, TASK_EVENT_DEBOUNCE_MS, TaskEventHub, WS_PATHS, WebSocketPathStore, addressAllowed, apply, assertExtensionId, configuredRemoteProvider, createCaddySite, createFrpAttachPlan, createFrpAttachTemplate, createFrpAttachTemplateParts, createFrpServerTemplate, createFrpcToml, createMobileAccessService, createRestrictedFrpServerTemplate, ensureFrpIngressCertificate, evaluateCertificateLifetime, frpAttachVpsParts, frpIngressPaths, frpIngressSelfCheck, frpProxyName, inject, isCloudflaredRegistration, isFrpSelfSignedIngress, isGloballyRoutableIpv4, isLoopbackAddress, issueServerCertificate, mergeSavedCloudflaredTunnelSettings, mergeSavedFrpSettings, mergeSavedFrpTarget, name, normalizeWebSocketPaths, originGatewayConfig, parseAuthority, parseCidr, parseCloudflaredOrigin, parseCloudflaredTunnelSettings, parseControlFile, parseDeviceSnapshot, parseExtensionManifest, parseFrpSettings, parseGatewayConfig, parseMobileAccessControlState, parseOriginSettings, parseRemoteProviderState, probeOriginCertificate, readCertificateRenewal, resolveAuthority, resolveFrpEntryTls, resolveFrpMode, resolveFrpPublicPort, resolveFrpVhostHttpPort, resolveHostExecution, rewriteMobileIndex, validateAttachSettings, validateCloudflaredTunnelHostname, validateCloudflaredTunnelPort, validateCloudflaredTunnelToken, validateFrpEntryTls, validateFrpMode, validateFrpProxyName, validateFrpPublicOrigin, validateFrpPublicPort, validateFrpServerAddress, validateFrpServerPort, validateFrpToken, validateFrpVhostHttpPort, validateOriginAllowedCidrs, validateOriginListenHost, validateOriginListenPort, validateOriginPublicOrigin, validateWebSocketPath, watchTaskCompletions };

//# sourceMappingURL=index.mjs.map