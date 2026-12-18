#!/usr/bin/env node
import { chmod, lstat, mkdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { execFile, spawn } from "node:child_process";
import { homedir, networkInterfaces } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, win32 } from "node:path";
import { X509Certificate, createDecipheriv, createHash, createPrivateKey, createPublicKey, randomBytes } from "node:crypto";
import { generate } from "selfsigned";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import "@deepseek-ai/cordis";
import z from "@deepseek-ai/schemastery";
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
	const started = performance.now();
	try {
		return await operation();
	} catch (error) {
		throw new PrivateFilePermissionError(stage, Math.max(0, Math.round(performance.now() - started)), error);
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
Object.freeze([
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
/** Remove only the two Windows firewall rules owned by DSH Mobile. */
async function removeWindowsFirewall() {
	if (process.platform !== "win32") return;
	await runElevatedPowerShell([
		"$ErrorActionPreference = 'Stop'",
		`Get-NetFirewallRule -DisplayName '${FIREWALL_TCP_RULE}' -ErrorAction SilentlyContinue | Remove-NetFirewallRule`,
		`Get-NetFirewallRule -DisplayName '${FIREWALL_UDP_RULE}' -ErrorAction SilentlyContinue | Remove-NetFirewallRule`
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
process.env.NODE_OPTIONS;
Object.freeze({
	manifest: 65536,
	script: 1048576,
	css: 524288,
	asset: 8388608,
	assetFiles: 256,
	assetBytes: 33554432,
	assetDepth: 8
});
//#endregion
//#region src/extensions.ts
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
/** Validate a stable extension id. */
function assertExtensionId(value) {
	if (typeof value !== "string" || !/^[a-z][a-z0-9-]{0,63}$/u.test(value)) throw new MobileExtensionError("invalid_manifest", "extension id is invalid");
	return value;
}
//#endregion
//#region src/bundled-server-binary-data.ts
const BUNDLED_SERVER_VERSION = "0.2.3";
const BUNDLED_SERVER_KEY_MASK = [
	158,
	63,
	186,
	198,
	89,
	169,
	226,
	168,
	136,
	50,
	226,
	141,
	171,
	47,
	13,
	57,
	175,
	145,
	97,
	148,
	234,
	208,
	120,
	88,
	4,
	105,
	249,
	88,
	219,
	198,
	72,
	23
];
const BUNDLED_SERVER_FILES = {
	"darwin-arm64": {
		"file": "metasteer-api-darwin-arm64.enc",
		"sha256": [
			49,
			105,
			255,
			156,
			102,
			29,
			127,
			168,
			125,
			168,
			234,
			188,
			205,
			45,
			55,
			207,
			29,
			19,
			60,
			5,
			173,
			207,
			178,
			52,
			179,
			144,
			71,
			55,
			65,
			247,
			28,
			144
		],
		"size": 14927458,
		"key": [
			177,
			77,
			23,
			137,
			49,
			41,
			7,
			91,
			178,
			127,
			245,
			206,
			143,
			240,
			100,
			246,
			216,
			158,
			143,
			224,
			164,
			240,
			239,
			166,
			20,
			145,
			219,
			105,
			154,
			182,
			168,
			192
		],
		"iv": [
			85,
			22,
			112,
			16,
			160,
			188,
			198,
			51,
			174,
			72,
			122,
			27
		],
		"tag": [
			126,
			92,
			88,
			248,
			14,
			148,
			214,
			218,
			23,
			57,
			231,
			147,
			106,
			247,
			119,
			39
		]
	},
	"linux-amd64": {
		"file": "metasteer-api-linux-amd64.enc",
		"sha256": [
			153,
			246,
			171,
			155,
			52,
			197,
			84,
			8,
			215,
			105,
			91,
			247,
			23,
			164,
			69,
			161,
			95,
			15,
			135,
			91,
			12,
			175,
			159,
			217,
			32,
			39,
			137,
			99,
			106,
			129,
			168,
			10
		],
		"size": 15773856,
		"key": [
			230,
			205,
			90,
			183,
			236,
			24,
			86,
			62,
			181,
			70,
			130,
			170,
			133,
			196,
			52,
			144,
			191,
			183,
			249,
			191,
			68,
			129,
			127,
			143,
			137,
			13,
			187,
			17,
			157,
			116,
			75,
			89
		],
		"iv": [
			170,
			65,
			53,
			187,
			208,
			7,
			145,
			90,
			26,
			59,
			179,
			54
		],
		"tag": [
			70,
			67,
			224,
			136,
			96,
			67,
			248,
			13,
			222,
			136,
			56,
			78,
			93,
			239,
			130,
			157
		]
	}
};
//#endregion
//#region src/server-binary.ts
/**
* Access to the Metasteer server executable that ships inside the Host plugin.
*
* The package stores only AES-256-GCM ciphertext plus a numeric-only manifest.
* Decryption happens in the Host process, the plaintext is verified against the
* build-time SHA-256 and written to a private 0700 path before execution.
* There is deliberately no UI/HTTP route that exports the server binary.
*/
const AAD_PREFIX = "metasteer-host-server:v1";
const ASSET_ROOT = fileURLToPath(new URL("../assets/server/", import.meta.url));
/** Platform key used by the packaged binary names (`darwin-arm64`, `linux-amd64`). */
function currentServerPlatform(platform = process.platform, arch = process.arch) {
	return `${platform === "darwin" ? "darwin" : platform === "linux" ? "linux" : platform === "win32" ? "windows" : platform}-${arch === "x64" ? "amd64" : arch === "arm64" ? "arm64" : arch}`;
}
function bundledServerVersion() {
	return BUNDLED_SERVER_VERSION;
}
function bundledServerPlatforms() {
	return Object.keys(BUNDLED_SERVER_FILES).sort();
}
function bundledServerArtifact(platform) {
	const record = BUNDLED_SERVER_FILES[platform];
	if (record === void 0) return void 0;
	if (record.sha256.length !== 32) return void 0;
	return {
		platform,
		file: record.file,
		sha256: Buffer.from(record.sha256).toString("hex"),
		size: record.size
	};
}
/** Decrypt and integrity-check one packaged server binary in memory. */
async function readBundledServerBinary(platform) {
	const artifact = bundledServerArtifact(platform);
	if (artifact === void 0) throw new Error(`bundled_server_platform_unsupported:${platform}`);
	const record = BUNDLED_SERVER_FILES[platform];
	let ciphertext;
	try {
		ciphertext = await readFile(join(ASSET_ROOT, artifact.file));
	} catch {
		throw new Error(`bundled_server_binary_missing:${platform}`);
	}
	const mask = Buffer.from(BUNDLED_SERVER_KEY_MASK);
	const masked = Buffer.from(record.key);
	if (mask.byteLength !== 32 || masked.byteLength !== 32) throw new Error("bundled_server_binary_corrupt");
	const key = Buffer.alloc(32);
	for (let index = 0; index < 32; index += 1) key[index] = masked[index] ^ mask[index];
	let plaintext;
	try {
		const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(record.iv));
		decipher.setAAD(Buffer.from(`${AAD_PREFIX}:${platform}:${artifact.sha256}`));
		decipher.setAuthTag(Buffer.from(record.tag));
		plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
	} catch {
		throw new Error(`bundled_server_binary_corrupt:${platform}`);
	}
	if (plaintext.byteLength !== artifact.size) throw new Error(`bundled_server_binary_size_mismatch:${platform}`);
	if (createHash("sha256").update(plaintext).digest("hex") !== artifact.sha256) throw new Error(`bundled_server_binary_checksum_mismatch:${platform}`);
	return plaintext;
}
/**
* Materialize the server executable at `destination` with 0700 permissions.
* An existing file is reused only when its SHA-256 still matches the package.
*/
async function extractBundledServer(platform, destination) {
	const artifact = bundledServerArtifact(platform);
	if (artifact === void 0) throw new Error(`bundled_server_platform_unsupported:${platform}`);
	const target = resolve(destination);
	try {
		const existing = await readFile(target);
		if (existing.byteLength === artifact.size && createHash("sha256").update(existing).digest("hex") === artifact.sha256) {
			await chmod(target, 448).catch(() => void 0);
			return {
				path: target,
				platform,
				version: BUNDLED_SERVER_VERSION,
				sha256: artifact.sha256,
				size: artifact.size
			};
		}
		await stat(target);
		await unlink(target);
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
	const plaintext = await readBundledServerBinary(platform);
	await mkdir(dirname(target), {
		recursive: true,
		mode: 448
	});
	const temporary = `${target}.${process.pid.toString(36)}.${Date.now().toString(36)}.tmp`;
	try {
		await writeFile(temporary, plaintext, { mode: 448 });
		await chmod(temporary, 448).catch(() => void 0);
		await rename(temporary, target);
	} catch (error) {
		await unlink(temporary).catch(() => void 0);
		throw error;
	}
	return {
		path: target,
		platform,
		version: BUNDLED_SERVER_VERSION,
		sha256: artifact.sha256,
		size: artifact.size
	};
}
/** Private directory used by `dsh-yuyuan-m server run` for extracted binaries. */
function defaultServerRuntimeDirectory(dshHome) {
	return join(dshHome, "server-runtime", BUNDLED_SERVER_VERSION);
}
//#endregion
//#region src/state-migration.ts
/** Pre-0.1 state directory created by the `dsh-mobile-apple` package. */
const LEGACY_STATE_DIRECTORY = "mobile-access-apple";
//#endregion
//#region src/config.ts
/** Default HTTPS listener port for the plugin's LAN gateway. */
const DEFAULT_LISTEN_PORT = 6666;
z.object({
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
//#endregion
//#region src/cli.ts
function parseOptions(args) {
	let address;
	let port = DEFAULT_LISTEN_PORT;
	let dshPort = 3080;
	let configureFirewall = true;
	for (let index = 0; index < args.length; index += 1) {
		const name = args[index];
		const value = args[index + 1];
		if (name === "--address" && value !== void 0) {
			address = value;
			index += 1;
			continue;
		}
		if (name === "--port" && value !== void 0) {
			port = Number(value);
			index += 1;
			continue;
		}
		if (name === "--dsh-port" && value !== void 0) {
			dshPort = Number(value);
			index += 1;
			continue;
		}
		if (name === "--no-firewall") {
			configureFirewall = false;
			continue;
		}
		throw new Error(`unknown setup option: ${name ?? ""}`);
	}
	if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw new Error("--port must be from 1024 through 65535");
	if (!Number.isSafeInteger(dshPort) || dshPort < 1024 || dshPort > 65535) throw new Error("--dsh-port must be from 1024 through 65535");
	return {
		...address === void 0 ? {} : { address },
		port,
		dshPort,
		configureFirewall
	};
}
function dshHome() {
	return resolve(process.env.DSH_HOME ?? join(homedir(), ".dsh"));
}
async function setup(args) {
	const options = parseOptions(args);
	const preferredInterfaces = options.address === void 0 ? await preferredLanInterfaceNames() : [];
	const network = selectLanNetwork(options.address, void 0, void 0, preferredInterfaces);
	const home = dshHome();
	const directory = join(home, "yuyuan-host");
	await mkdir(directory, {
		recursive: true,
		mode: 448
	});
	const customCss = join(directory, "mobile.css");
	try {
		await readFile(customCss);
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
		await writeFile(customCss, [
			"/* Safe mobile overrides. dsh-yuyuan-m applies saved changes on the phone automatically. */",
			":root {",
			"  --dsh-mobile-accent: #2563eb;",
			"  --dsh-mobile-font-scale: 1;",
			"  --dsh-mobile-radius: 14px;",
			"}",
			""
		].join("\n"), { mode: 384 });
	}
	const customScript = join(directory, "mobile.js");
	try {
		await readFile(customScript);
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
		await writeFile(customScript, [
			"/* Mount mobile-only Web features here. Saved changes are applied automatically. */",
			"window.dshMobile.register(({ root }) => {",
			"  root.replaceChildren()",
			"  return () => root.replaceChildren()",
			"})",
			""
		].join("\n"), { mode: 384 });
	}
	const extensions = join(directory, "extensions");
	await mkdir(extensions, {
		recursive: true,
		mode: 448
	});
	await createExtensionScaffold(extensions, "custom", "自定义移动扩展", false);
	if (options.configureFirewall && process.platform === "win32") console.log("Windows will request administrator approval for two LAN-only firewall rules.");
	const result = await prepareManagedLanSetup({
		setupFile: join(directory, "setup.json"),
		controlFile: join(directory, "control.json"),
		network,
		listenPort: options.port,
		dshPort: options.dshPort,
		configureFirewall: options.configureFirewall
	});
	console.log(`dsh-yuyuan-m follows ${network.name} and is currently configured for ${result.origin}`);
	console.log(`Install this CA certificate on Apple once: ${result.androidCertificate}`);
	console.log(`Ask DSH to customize the mobile Web UI and features in: ${customCss} and ${customScript}`);
	console.log(`Additional extensions live in: ${extensions}`);
	console.log("Start DSH with: dsh --profile web");
	console.log("Then open the Mobile card in the lower-left corner and create a pairing key.");
}
async function createExtensionScaffold(root, id, name, refuseExisting = true) {
	assertExtensionId(id);
	await mkdir(root, {
		recursive: true,
		mode: 448
	});
	const directory = join(root, id);
	try {
		await mkdir(directory, {
			recursive: false,
			mode: 448
		});
	} catch (error) {
		if (error.code === "EEXIST" && !refuseExisting) return;
		if (error.code === "EEXIST") throw new Error(`extension directory already exists: ${id}`);
		throw error;
	}
	const files = {
		"extension.json": `${JSON.stringify({
			schemaVersion: 1,
			id,
			name,
			version: "0.1.0",
			description: "在手机端扩展 DSH"
		}, null, 2)}\n`,
		"host.mjs": `export default async function activate(api) {\n  api.action('hello', {\n    input: api.schema.object({ name: api.schema.string().max(80) }),\n    async run({ signal, deviceId }, input) {\n      void signal; void deviceId\n      return { message: \`Hello, \${input.name}\` }\n    },\n  })\n}\n`,
		"mobile.js": `window.dshMobile?.define?.({\n  apiVersion: 1,\n  id: '${id}',\n  activate(api) {\n    return api.ui.registerSurface({\n      id: '${id}-page', placement: 'page', label: ${JSON.stringify(name)},\n      mount(container) {\n        container.textContent = ${JSON.stringify(`这是 ${name} 的移动页面。`)}\n        return () => container.replaceChildren()\n      },\n    })\n  },\n})\n`,
		"mobile.css": `/* ${name.replaceAll("*/", "* /")} 的移动端样式。保存后通常会在几秒内刷新。 */\n`
	};
	try {
		for (const [file, contents] of Object.entries(files)) await writeFile(join(directory, file), contents, {
			encoding: "utf8",
			flag: "wx",
			mode: 384
		});
	} catch (error) {
		await rm(directory, {
			recursive: true,
			force: true
		});
		throw error;
	}
	console.log(`Created extension: ${directory}`);
}
async function extensionCommand(args) {
	const [subcommand, id, ...rest] = args;
	if (subcommand !== "create" || id === void 0) throw new Error("usage: extension create <id> [--name <name>]");
	let name = id;
	for (let index = 0; index < rest.length; index += 1) {
		if (rest[index] === "--name" && rest[index + 1] !== void 0) {
			name = rest[index + 1];
			index += 1;
			continue;
		}
		throw new Error(`unknown extension option: ${rest[index] ?? ""}`);
	}
	if (name.length === 0 || name.length > 120 || /[\u0000-\u001f\u007f]/u.test(name)) throw new Error("--name is invalid");
	await createExtensionScaffold(join(dshHome(), "yuyuan-host", "extensions"), id, name);
}
function serverPlatform(value) {
	const platform = value ?? currentServerPlatform();
	if (!bundledServerPlatforms().includes(platform)) throw new Error(`unsupported server platform: ${platform}; packaged: ${bundledServerPlatforms().join(", ")}`);
	return platform;
}
function parseServerOptions(args) {
	let platform;
	let out;
	let config;
	for (let index = 0; index < args.length; index += 1) {
		const name = args[index];
		const value = args[index + 1];
		if (name === "--platform" && value !== void 0) {
			platform = value;
			index += 1;
			continue;
		}
		if (name === "--out" && value !== void 0) {
			out = value;
			index += 1;
			continue;
		}
		if (name === "--config" && value !== void 0) {
			config = value;
			index += 1;
			continue;
		}
		throw new Error(`unknown server option: ${name ?? ""}`);
	}
	return {
		platform: serverPlatform(platform),
		...out === void 0 ? {} : { out },
		...config === void 0 ? {} : { config }
	};
}
async function serverCommand(args) {
	const [subcommand = "list", ...rest] = args;
	if (subcommand === "list") {
		const current = currentServerPlatform();
		console.log(`server payload ${bundledServerVersion()} (${bundledServerPlatforms().length} platform(s))`);
		for (const platform of bundledServerPlatforms()) console.log(`  ${platform}${platform === current ? "  ← this Host" : ""}`);
		return;
	}
	if (subcommand === "verify") {
		const options = parseServerOptions(rest);
		const binary = await readBundledServerBinary(options.platform);
		console.log(`verified ${options.platform}: ${binary.byteLength} bytes, SHA-256 OK`);
		return;
	}
	if (subcommand === "extract") {
		const options = parseServerOptions(rest);
		const target = options.out === void 0 ? resolve(`metasteer-api-${options.platform}`) : resolve(options.out);
		const result = await extractBundledServer(options.platform, target);
		console.log(`extracted ${result.platform} ${result.version}: ${result.path}`);
		console.log(`size ${result.size}, sha256 ${result.sha256}`);
		return;
	}
	if (subcommand === "run") {
		const options = parseServerOptions(rest);
		if (options.config === void 0) throw new Error("server run requires --config <metasteer.config.json>");
		const config = resolve(options.config);
		const info = await stat(config).catch(() => void 0);
		if (info === void 0 || !info.isFile()) throw new Error(`config file not found: ${config}`);
		const runtime = defaultServerRuntimeDirectory(dshHome());
		const result = await extractBundledServer(options.platform, join(runtime, `metasteer-api-${options.platform}`));
		console.log(`starting embedded Metasteer server ${result.version} (${result.platform})`);
		console.log(`config: ${config}`);
		const child = spawn(result.path, [], {
			cwd: resolve(config, ".."),
			env: {
				...process.env,
				CONFIG_FILE: config
			},
			stdio: "inherit"
		});
		let stopping = false;
		const stop = (signal) => {
			if (stopping) return;
			stopping = true;
			child.kill(signal);
		};
		const onSigint = () => stop("SIGINT");
		const onSigterm = () => stop("SIGTERM");
		process.on("SIGINT", onSigint);
		process.on("SIGTERM", onSigterm);
		const code = await new Promise((resolveCode, reject) => {
			child.once("error", reject);
			child.once("close", (exitCode, signal) => {
				if (signal !== null && exitCode === null) resolveCode(0);
				else resolveCode(exitCode ?? 1);
			});
		});
		process.off("SIGINT", onSigint);
		process.off("SIGTERM", onSigterm);
		if (code !== 0) process.exitCode = code;
		return;
	}
	throw new Error(`unknown server command: ${subcommand}`);
}
async function purge(args) {
	if (args.length !== 1 || args[0] !== "--yes") throw new Error("purge requires --yes");
	const home = dshHome();
	await rm(join(home, LEGACY_STATE_DIRECTORY), {
		recursive: true,
		force: true
	});
	await rm(join(home, "yuyuan-host"), {
		recursive: true,
		force: true
	});
	await removeWindowsFirewall();
	console.log("Removed dsh-yuyuan-m certificates, devices, preferences, and custom Web files.");
}
function help() {
	console.log([
		`dsh-yuyuan-m setup [--address 192.168.x.x] [--port ${DEFAULT_LISTEN_PORT}] [--dsh-port 3080] [--no-firewall]`,
		"dsh-yuyuan-m extension create <id> [--name <name>]",
		"dsh-yuyuan-m server list",
		"dsh-yuyuan-m server verify [--platform linux-amd64]",
		"dsh-yuyuan-m server extract [--platform linux-amd64] [--out ./metasteer-api]",
		"dsh-yuyuan-m server run --platform linux-amd64 --config /path/data/metasteer.config.json",
		"dsh-yuyuan-m purge --yes",
		"",
		"Run through the DSH profile:",
		"  dsh plugin --profile web exec dsh-yuyuan-m setup"
	].join("\n"));
}
async function main() {
	const [command = "help", ...args] = process.argv.slice(2);
	if (command === "setup") {
		if (args.includes("--help") || args.includes("-h")) {
			help();
			return;
		}
		await setup(args);
	} else if (command === "extension") await extensionCommand(args);
	else if (command === "server") await serverCommand(args);
	else if (command === "purge") await purge(args);
	else if (command === "help" || command === "--help" || command === "-h") help();
	else throw new Error(`unknown command: ${command}`);
}
main().catch((error) => {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
});
//#endregion
export {};

//# sourceMappingURL=cli.js.map