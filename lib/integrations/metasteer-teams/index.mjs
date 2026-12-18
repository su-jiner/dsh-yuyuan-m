import z from "@deepseek-ai/schemastery";
import { LlmError, ReasoningEffortId, createUserMessage } from "@deepseek-ai/dsh-llm";
import * as dshSession from "@deepseek-ai/dsh-session";
import { SubagentError, foldSubagentDescriptor } from "@deepseek-ai/dsh-subagent";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { isAbsolute, join, relative, sep } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { closeSync, lstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync } from "node:fs";
import { installModelSelection } from "@deepseek-ai/dsh-agent";
import { fileURLToPath } from "node:url";
//#region src/integrations/metasteer-teams/tool-names.ts
/** Stable business API names; exposure changes never rename these operations. */
const TEAM_TOOL_NAMES = [
	"metasteer_teams_create",
	"metasteer_teams_approve",
	"metasteer_teams_edit_plan",
	"metasteer_teams_add_member",
	"metasteer_teams_remove_member",
	"metasteer_teams_create_task",
	"metasteer_teams_reassign_task",
	"metasteer_teams_claim_task",
	"metasteer_teams_update_task",
	"metasteer_teams_amend_task",
	"metasteer_teams_send_message",
	"metasteer_teams_status",
	"metasteer_teams_resume",
	"metasteer_teams_delete"
];
const MEMBER_TOOL_NAMES = [
	"metasteer_teams_claim_task",
	"metasteer_teams_update_task",
	"metasteer_teams_send_message",
	"metasteer_teams_status"
];
const CAPTAIN_TOOL_NAMES = TEAM_TOOL_NAMES.filter((name) => !MEMBER_TOOL_NAMES.includes(name));
//#endregion
//#region src/integrations/metasteer-teams/tool-policies.ts
/**
* Owner-declared, reusable per-member tool policies (#59).
*
* A deployment owner declares reusable policies under `toolPolicies`; a member
* *selects* one by id (`tool_policy` on `metasteer_teams_add_member`, an inline
* plan member, or a profile member row). The Captain model can therefore only
* choose an existing policy — it can never submit raw allow/deny lists or
* invent one at runtime.
*
* One pure resolver turns the selection into the immutable effective filter
* that is persisted on the member (`toolPolicy` + `toolFilter`) and handed to
* the existing `startContinuable({ toolFilter })` seam, which hides the named
* tools from the child's schemas and rejects their execution. This is tool
* visibility / invocation policy for global tools, not an OS sandbox.
*
* Invariants (issue #59):
* 1. the captain-only deny list always applies and cannot be undone by a
*    policy — the host intersects `allow` and `deny`, so a denied name never
*    becomes visible again;
* 2. the four member coordination tools stay available, and a policy may not
*    deny them;
* 3. an allow-list policy explicitly includes those coordination tools;
* 4. the effective deny list is the union of the policy deny list and the
*    captain-only deny list.
* @module metasteer-teams/tool-policies
*/
/** Host tools denied when member delegation is switched off (`memberMaxDepth: 0`). */
const DEPTH_DENY_TOOLS = ["subagent", "send_message"];
/** The PTC presentation transport is reserved and cannot be named by a filter. */
const RESERVED_TOOL_NAME = "run_code";
/**
* Deny names the lenient spawn retry may drop when the host reports them
* unknown: exactly the built-in captain-only and depth entries (#163/#164).
* Names an owner policy declares are never relaxed — a policy that the host
* cannot apply must fail loud instead of silently applying a different one.
*/
const BUILTIN_DENY_TOOLS = [...CAPTAIN_TOOL_NAMES, ...DEPTH_DENY_TOOLS];
/** Trim, drop blanks, and de-duplicate names, preserving first-seen order. */
function dedupeToolNames(names) {
	const seen = /* @__PURE__ */ new Set();
	const result = [];
	for (const raw of names) {
		const name = raw.trim();
		if (name === "" || seen.has(name)) continue;
		seen.add(name);
		result.push(name);
	}
	return result;
}
/**
* Validate and normalize one declared policy. Empty policies and empty lists
* are configuration mistakes: an `allow: []` policy would hide even the
* coordination tools, and a policy with neither list restricts nothing.
* Denying a required coordination tool is rejected for the same reason.
* @param id - the policy id, used in error messages.
* @param policy - the declared policy.
* @returns the normalized policy (trimmed, de-duplicated, blanks dropped).
*/
function normalizeToolPolicy(id, policy) {
	const allow = policy.allow === void 0 ? void 0 : dedupeToolNames(policy.allow);
	const deny = policy.deny === void 0 ? void 0 : dedupeToolNames(policy.deny);
	if (allow === void 0 && deny === void 0) throw new Error(`tool policy "${id}" must declare "allow" and/or "deny"`);
	if (allow !== void 0 && allow.length === 0) throw new Error(`tool policy "${id}" has an empty allow list`);
	if (deny !== void 0 && deny.length === 0) throw new Error(`tool policy "${id}" has an empty deny list`);
	if ([...allow ?? [], ...deny ?? []].filter((name) => name === RESERVED_TOOL_NAME).length > 0) throw new Error(`tool policy "${id}" names the reserved presentation transport "${RESERVED_TOOL_NAME}"`);
	const required = (deny ?? []).filter((name) => MEMBER_TOOL_NAMES.includes(name));
	if (required.length > 0) throw new Error(`tool policy "${id}" denies required member coordination tool${required.length > 1 ? "s" : ""} ${required.join(", ")}; those tools stay available to every member`);
	return {
		...allow === void 0 ? {} : { allow },
		...deny === void 0 ? {} : { deny }
	};
}
/**
* Validate every configured policy once, at plugin mount, so a malformed
* deployment config fails loud instead of at the first member creation.
* @param raw - the configured `toolPolicies` map.
* @returns normalized policies keyed by trimmed id.
*/
function parseToolPolicies(raw) {
	const policies = Object.create(null);
	for (const [rawId, policy] of Object.entries(raw ?? {})) {
		const id = rawId.trim();
		if (id === "") throw new Error("configured toolPolicies include an empty policy id");
		if (Object.hasOwn(policies, id)) throw new Error(`configured toolPolicies include duplicate policy id "${id}"`);
		policies[id] = normalizeToolPolicy(id, policy);
	}
	return policies;
}
/**
* The policy behind one selected id, or `undefined` when this deployment no
* longer declares it (a config change after the member was created). Used on
* paths that must not fail a durable record merely because the owner edited
* configuration; selection itself uses {@link requireToolPolicy}.
* @param policies - normalized configured policies.
* @param id - the selected policy id.
* @returns the declared policy, or undefined.
*/
function optionalToolPolicy(policies, id) {
	return Object.hasOwn(policies, id) ? policies[id] : void 0;
}
/**
* The deny names one spawn may relax for a member that selected a policy.
*
* The built-in captain/depth entries keep the #163/#164 recovery path, but a
* name the owner explicitly declared in the policy's own `deny` list is never
* relaxable — even when it is also a built-in entry (`send_message` and
* `subagent` are depth entries, and every captain-only name is a built-in
* deny). Dropping such a name would spawn the member under a different policy
* than the owner declared, which is contract drift rather than recovery.
* @param policy - the member's selected policy, or undefined when the member
*   selected none (or the id is no longer configured).
* @param policySelected - whether the member selected a policy at all. A
*   selected id whose policy is no longer configured relaxes nothing, so the
*   member fails loud instead of spawning under an unknown filter.
* @returns the deny names the lenient retry may drop.
*/
function memberSpawnRelaxableDeny(policy, policySelected = policy !== void 0) {
	if (!policySelected) return BUILTIN_DENY_TOOLS;
	if (policy === void 0) return [];
	const ownerDeny = new Set(policy.deny ?? []);
	return BUILTIN_DENY_TOOLS.filter((name) => !ownerDeny.has(name));
}
/**
* The policy behind one selected id. A model-facing selection may only name a
* policy the deployment owner declared, so an unknown id is an error raised
* before any member is persisted.
* @param policies - normalized configured policies.
* @param id - the selected policy id.
* @returns the declared policy.
*/
function requireToolPolicy(policies, id) {
	const policy = Object.hasOwn(policies, id) ? policies[id] : void 0;
	if (policy === void 0) {
		const available = Object.keys(policies).sort();
		throw new Error(`unknown tool policy "${id}"${available.length === 0 ? " (no toolPolicies are configured in this deployment)" : ` (configured: ${available.join(", ")})`}`);
	}
	return policy;
}
/**
* Turn a selected policy (or no policy) into the immutable effective filter.
*
* Without `knownTools` the host's delegation names are forwarded verbatim, as
* before #163: the spawn retry drops whatever the host reports unknown.
* @param policy - the normalized policy, or undefined for the legacy behavior.
* @param context - depth cap and the host's restrictable-name view.
* @returns the effective filter handed to `startContinuable`.
*/
function resolveMemberToolFilter(policy, context = {}) {
	if (policy !== void 0 && policy.allow === void 0 && policy.deny === void 0) throw new Error("a tool policy must declare \"allow\" and/or \"deny\"");
	const depthDeny = context.maxDepth === 0 ? DEPTH_DENY_TOOLS.filter((name) => context.knownTools === void 0 || context.knownTools.has(name)) : [];
	const deny = dedupeToolNames([
		...policy?.deny ?? [],
		...CAPTAIN_TOOL_NAMES,
		...depthDeny
	]);
	if (policy?.allow === void 0) return { deny };
	const allow = dedupeToolNames([...policy.allow, ...MEMBER_TOOL_NAMES]).filter((name) => !deny.includes(name));
	if (allow.length === 0) throw new Error("a tool policy allow list cannot be empty once captain-only tools are removed");
	return {
		allow,
		deny
	};
}
//#endregion
//#region src/integrations/metasteer-teams/harness-compat.ts
/**
* Exact protocol exported by dsh-subagent/internal in Alpha.5 and rc.1.
* That subpath does not exist in Alpha.2, so importing it statically prevents
* the plugin from loading there. This small adapter uses the same process-
* stable symbol and call signature as upstream queueHostSubagentPrompt.
* Source: packages/subagent/subagent/src/internal.ts at dsh-v0.1.2-rc.1.
*/
const hostPromptQueue = Symbol.for("dsh.subagent.queuePrompt");
const hostPromptDeliver = Symbol.for("dsh.subagent.deliverPrompt");
function usesManagedActivations(runtime) {
	return typeof runtime.startActivation === "function";
}
async function startMember(runtime, spec) {
	const host = runtime;
	if (typeof host.startActivation === "function") {
		const { persona: _persona, toolFilter: _filter, ...request } = spec.request;
		const activation = await host.startActivation.call(runtime, treeBoundary(runtime) === void 0 ? {
			...spec,
			request,
			delivery: "parent"
		} : {
			provider: spec.provider,
			label: spec.label,
			...request,
			signal: spec.signal,
			delivery: "parent"
		});
		activation.result.catch(() => void 0);
		return activation;
	}
	if (typeof host.startContinuable !== "function") return unsupported("missing member creation API");
	return host.startContinuable.call(runtime, spec);
}
/** Wrap every available creation API, restoring only this plugin's own methods. */
function guardSubagentCreation(ctx, check) {
	const runtime = ctx.subagents;
	ctx.effect(() => {
		const disposers = [];
		for (const key of [
			"start",
			"startContinuable",
			"startActivation"
		]) {
			const original = runtime[key];
			if (typeof original !== "function") continue;
			const descriptor = Object.getOwnPropertyDescriptor(runtime, key);
			const guarded = async (...args) => {
				check((key === "start" ? args[1] : args[0].request).parent);
				return Reflect.apply(original, ctx.subagents, args);
			};
			Object.defineProperty(runtime, key, {
				value: guarded,
				writable: true,
				configurable: true
			});
			disposers.push(() => {
				if (Object.getOwnPropertyDescriptor(runtime, key)?.value !== guarded) return;
				if (descriptor === void 0) Reflect.deleteProperty(runtime, key);
				else Object.defineProperty(runtime, key, descriptor);
			});
		}
		return () => {
			for (const dispose of disposers) dispose();
		};
	}, "metasteer-teams: member delegation budget");
}
function boundary(runtime) {
	return runtime;
}
function treeBoundary(runtime) {
	const tree = runtime;
	if (typeof tree.rootOf !== "function" || typeof tree.prompt !== "function") return void 0;
	if (typeof tree.manager?.deliverToMember !== "function" || typeof tree.manager.dispose !== "function") return void 0;
	if (!(tree.manager.resident instanceof Map)) return void 0;
	return tree;
}
function deliverTreePrompt(runtime, tree, parent, childId, content, source, signal, delivery) {
	const root = tree.rootOf.call(runtime, parent);
	return tree.manager.deliverToMember.call(tree.manager, root, childId, content, {
		source,
		signal,
		delivery,
		authorize: () => {
			if (tree.rootOf.call(runtime, parent) !== root) throw new SubagentError("MetasteerTeams caller left its subagent tree", "UNAUTHORIZED");
		}
	});
}
function unsupported(detail) {
	throw new Error(`metasteer-teams: unsupported Harness subagent contract (${detail}); use an explicitly tested Harness version and a coherent dependency installation`);
}
/** Package identity a released plugin-wrapper source names on older hosts. */
const AGENT_TEAMS_PLUGIN_NAME = "@nanmicoder/metasteer-teams";
/**
* Stored format generation observed on a live session, when the host exposes it.
*
* The module constant is only a fallback: a plugin can resolve a *nested*
* `@deepseek-ai/dsh-session` copy that belongs to a different host generation
* than the process loading it (a profile whose lockfile pins the DSH package
* line, a Desktop shell with an embedded core, a duplicated store). That copy
* then reports the wrong generation — 0 on a v4 host — which selects the
* retired `plugin` wrapper and makes every durable MetasteerTeams message fail the
* host's own admission check (#236). The live session header belongs to the
* host that persists the message, so it outranks the resolved module.
*/
function observedSessionFormatVersion(subject) {
	const version = subject?.session?.header?.version;
	return typeof version === "number" && Number.isSafeInteger(version) && version >= 0 ? version : void 0;
}
/**
* Stored session format generation of the running host; 0 when neither the live
* session nor the resolved module exposes one.
* @param observed - a live session observation; preferred over the module constant.
*/
function hostSessionFormatVersion(observed) {
	if (typeof observed === "number" && Number.isSafeInteger(observed) && observed >= 0) return observed;
	const version = dshSession.SESSION_FORMAT_VERSION;
	return typeof version === "number" && Number.isSafeInteger(version) && version >= 0 ? version : 0;
}
/**
* Source for one MetasteerTeams-authored message on the running host.
*
* Current hosts mint producer-owned kinds: the Harness documents message
* sources as a merge-extensible vocabulary without a catch-all, so this plugin
* declares its own. Hosts that still store a pre-v3 generation are a different
* contract — their released v2→v3 migration rejects any source outside the
* released vocabulary, which is exactly how a plugin kind written on an older
* supported host poisons its session log for every later host. On those hosts
* the released plugin wrapper is used instead; the goal and profile already
* travel in the message text.
* @param modern - the producer-owned source to use where the host admits it.
* @param observed - the live session's stored format generation, when callers
* have the owning agent at hand. Never trust the resolved module alone: on a
* host whose profile pins another DSH line it reports a retired generation and
* the v4 writer rejects the wrapper (#236).
* @returns a source accepted by the running host and by its migration chain.
*/
function metasteerTeamsSource(modern, observed) {
	if (hostSessionFormatVersion(observed) >= 3) return modern;
	return {
		kind: "plugin",
		plugin: AGENT_TEAMS_PLUGIN_NAME
	};
}
/**
* 0.1.6 moved startup admission to serial agent/created. Older created events
* have no source and precede session-start; ignore those until the old hook.
* Keep the removed event's type confined to this audited compatibility seam.
*/
function onAgentReady(ctx, listener) {
	const stopCreated = ctx.on("agent/created", (payload) => {
		if ("source" in payload) listener(payload.agent, true);
	});
	const stopLegacy = ctx.on("agent/session-start", ({ agent }) => listener(agent, false));
	return () => {
		stopCreated();
		stopLegacy();
	};
}
/** Read child-owned history, excluding any descriptor inherited from a parent. */
function sessionOwnEvents(session) {
	const current = session;
	if (typeof current.ownEvents === "function") return current.ownEvents.call(session);
	const legacy = session;
	if (!Array.isArray(legacy.events)) return unsupported("missing ownEvents/legacy session log");
	return legacy.events.slice(legacy.header.seedLength ?? 0);
}
/** Install before the first request, including cold resume, with HMR cleanup. */
function installContinuableMemberSetup(ctx, setup) {
	const runtime = boundary(ctx.subagents);
	if (typeof runtime.registerContinuableSetup === "function") {
		runtime.registerContinuableSetup.call(ctx.subagents, (childCtx) => {
			if (childCtx.agent === void 0) return unsupported("legacy setup lacks child Agent");
			return setup(childCtx, childCtx.agent);
		});
		return;
	}
	if (treeBoundary(ctx.subagents) === void 0 && (typeof runtime[hostPromptQueue] !== "function" && typeof runtime[hostPromptDeliver] !== "function" || typeof runtime.sendMessage !== "function")) {
		const probe = ctx.subagents;
		const manager = probe.manager;
		ctx.logger.warn("metasteer-teams: subagent shape %s", JSON.stringify({
			keys: Object.keys(probe),
			proto: Object.getOwnPropertyNames(Object.getPrototypeOf(probe)),
			manager: manager === void 0 ? null : Object.keys(manager),
			resident: manager?.resident instanceof Map ? "Map" : typeof manager?.resident,
			rootOf: typeof probe.rootOf,
			prompt: typeof probe.prompt
		}));
		return unsupported("missing continuable setup and modern host queue");
	}
	const installed = /* @__PURE__ */ new WeakSet();
	const active = /* @__PURE__ */ new Set();
	ctx.effect(() => {
		const attach = (agent, vetoable) => {
			if (installed.has(agent)) return;
			let teardown;
			try {
				teardown = setup(agent.ctx, agent);
			} catch (error) {
				if (vetoable) throw error;
				const failure = new Error(`metasteer-teams: member initialization failed: ${String(error)}`, { cause: error });
				ctx.logger.warn(failure.message);
				teardown = agent.ctx.on("agent/request", () => {
					throw failure;
				});
			}
			installed.add(agent);
			let disposed = false;
			const dispose = () => {
				if (disposed) return;
				disposed = true;
				active.delete(dispose);
				installed.delete(agent);
				teardown();
			};
			active.add(dispose);
			try {
				agent.ctx.effect(() => dispose, "metasteer-teams: child compatibility setup");
			} catch (error) {
				dispose();
				throw error;
			}
		};
		const stop = onAgentReady(ctx, attach);
		const cleanup = () => {
			stop();
			for (const dispose of [...active]) dispose();
		};
		try {
			for (const agent of ctx.agents.list()) attach(agent, false);
		} catch (error) {
			cleanup();
			throw error;
		}
		return cleanup;
	}, "metasteer-teams: member lifecycle compatibility");
}
/** Queue a distinct host-authored turn; never substitute model-message steer. */
async function queueMemberPrompt(runtime, parent, childId, content, signal) {
	const host = boundary(runtime);
	const source = metasteerTeamsSource({ kind: "metasteer-teams" }, observedSessionFormatVersion(parent));
	const tree = treeBoundary(runtime);
	if (tree !== void 0) return deliverTreePrompt(runtime, tree, parent, childId, content, source, signal, "queue");
	if (typeof host.followup === "function") return host.followup.call(runtime, parent, childId, content, {
		source,
		signal
	});
	const deliver = host[hostPromptDeliver];
	if (typeof deliver === "function") return deliver.call(runtime, parent, childId, content, source, signal, "queue");
	const queue = host[hostPromptQueue];
	if (typeof queue !== "function") return unsupported("missing host FIFO delivery");
	return queue.call(runtime, parent, childId, content, source, signal);
}
/** Coordination joins the nearest step, including waking an idle/cold child. */
async function steerMemberPrompt(runtime, parent, childId, content, signal, live) {
	const host = boundary(runtime);
	const source = metasteerTeamsSource({ kind: "metasteer-teams" }, observedSessionFormatVersion(live ?? parent));
	const tree = treeBoundary(runtime);
	if (tree !== void 0) return deliverTreePrompt(runtime, tree, parent, childId, content, source, signal, "steer");
	const deliver = host[hostPromptDeliver];
	if (typeof deliver === "function") return deliver.call(runtime, parent, childId, content, source, signal, "steer");
	if (typeof host.sendMessage === "function") return host.sendMessage.call(runtime, parent, childId, content, { signal });
	if (typeof host.followup === "function") {
		if (live === void 0) return queueMemberPrompt(runtime, parent, childId, content, signal);
		if (live.id !== childId || live.session.header.parentSession !== parent.id) throw new Error("invalid member steering authority");
		signal.throwIfAborted();
		const message = createUserMessage({
			content,
			source
		});
		live.steer(message);
		return message.id;
	}
	return unsupported("missing step-boundary message delivery");
}
/** Guard all resumable delivery paths, preserving the native service receiver. */
function guardSubagentDelivery(ctx, isRetired) {
	const runtime = ctx.subagents;
	const tree = treeBoundary(runtime);
	if (tree !== void 0) {
		const manager = tree.manager;
		ctx.effect(() => {
			const original = manager.deliverToMember;
			const descriptor = Object.getOwnPropertyDescriptor(manager, "deliverToMember");
			let active = true;
			const guarded = async (root, childId, content, options) => {
				if (active && await isRetired(root, childId)) throw new SubagentError(`MetasteerTeams member "${childId}" was retired and cannot be resumed`, "NOT_RESUMABLE");
				return original.call(manager, root, childId, content, options);
			};
			manager.deliverToMember = guarded;
			return () => {
				active = false;
				if (Object.getOwnPropertyDescriptor(manager, "deliverToMember")?.value !== guarded) return;
				if (descriptor === void 0) Reflect.deleteProperty(manager, "deliverToMember");
				else Object.defineProperty(manager, "deliverToMember", descriptor);
			};
		}, "metasteer-teams: tree retired-member guard");
		return;
	}
	const host = boundary(runtime);
	const legacy = host.followup;
	const queue = host[hostPromptQueue];
	const deliver = host[hostPromptDeliver];
	const send = host.sendMessage;
	if (typeof legacy !== "function" && (typeof queue !== "function" && typeof deliver !== "function" || typeof send !== "function")) return unsupported("cannot install complete retired-member guard");
	ctx.effect(() => {
		const descriptors = /* @__PURE__ */ new Map([
			["followup", Object.getOwnPropertyDescriptor(host, "followup")],
			[hostPromptQueue, Object.getOwnPropertyDescriptor(host, hostPromptQueue)],
			[hostPromptDeliver, Object.getOwnPropertyDescriptor(host, hostPromptDeliver)],
			["sendMessage", Object.getOwnPropertyDescriptor(host, "sendMessage")]
		]);
		let active = true;
		const check = async (sender, targetId) => {
			if (active && await isRetired(sender, targetId)) throw new SubagentError(`MetasteerTeams member "${targetId}" was retired and cannot be resumed`, "NOT_RESUMABLE");
		};
		const guardedLegacy = async (parent, childId, content, options) => {
			await check(parent, childId);
			return legacy.call(runtime, parent, childId, content, options);
		};
		const guardedQueue = async (parent, childId, content, source, signal) => {
			await check(parent, childId);
			return queue.call(runtime, parent, childId, content, source, signal);
		};
		const guardedSend = async (sender, targetId, content, options) => {
			await check(sender, targetId);
			return send.call(runtime, sender, targetId, content, options);
		};
		const guardedDeliver = async (parent, childId, content, source, signal, delivery) => {
			await check(parent, childId);
			return deliver.call(runtime, parent, childId, content, source, signal, delivery);
		};
		if (typeof legacy === "function") host.followup = guardedLegacy;
		if (typeof queue === "function") host[hostPromptQueue] = guardedQueue;
		if (typeof deliver === "function") host[hostPromptDeliver] = guardedDeliver;
		if (typeof send === "function") host.sendMessage = guardedSend;
		const restore = (key, installed) => {
			if (Object.getOwnPropertyDescriptor(host, key)?.value !== installed) return;
			const original = descriptors.get(key);
			if (original === void 0) Reflect.deleteProperty(host, key);
			else Object.defineProperty(host, key, original);
		};
		return () => {
			active = false;
			if (typeof legacy === "function") restore("followup", guardedLegacy);
			if (typeof queue === "function") restore(hostPromptQueue, guardedQueue);
			if (typeof deliver === "function") restore(hostPromptDeliver, guardedDeliver);
			if (typeof send === "function") restore("sendMessage", guardedSend);
		};
	}, "metasteer-teams: retired member guard");
}
/**
* Names the host's `tools.restrict()` would admit for this agent's layer
* chain, or undefined when the host does not expose its registry view.
* restrict() rejects unknown names with a hard error, so the spawn path must
* check entries against this view before forwarding them. Source:
* dsh-tools view()/restrict() in 0.1.5-rc.1; older Harness generations lack
* the surface and keep the verbatim list.
*/
function restrictableToolNames(agent) {
	const tools = (agent?.ctx)?.tools;
	if (typeof tools?.view !== "function") return void 0;
	try {
		const names = tools.view.call(tools, agent.ctx)?.restrictableNames;
		return names instanceof Set ? names : void 0;
	} catch {
		return;
	}
}
/**
* Member `toolFilter` for one spawn. Captain-only names are registered by
* this plugin itself and always resolvable; the depth-related entries name
* HOST tools and are only known under some compositions, so they must be
* resolved against the running host's registry: the delegation tool name is
* host configuration (dsh-tool-subagent `toolName`, default `subagent`,
* renamed per composition, e.g. `subagent_fork` in web-style profiles), and
* forwarding a name the host dropped aborts every member spawn (#163, #164).
* Depth enforcement itself does not depend on these names —
* installMemberDelegationGuard bounds descendant creation by parent chain.
*
* This is the legacy filter of a member without a configured tool policy; a
* selected policy resolves through `resolveMemberToolFilter` instead (#59).
*/
function memberToolFilter(maxDepth, knownTools) {
	return resolveMemberToolFilter(void 0, {
		maxDepth,
		knownTools
	});
}
/**
* Names a `tools.restrict()` rejection reported as unknown, or an empty list
* for every other failure. The host names the offenders verbatim
* (`tools.restrict() names unknown global tool "x"; known global tools: …`);
* only that report may relax a filter (#164, #166).
*/
function unknownToolNames(error) {
	const message = error instanceof Error ? error.message : String(error);
	if (!message.includes("unknown global tool")) return [];
	return [...message.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
}
/**
* Start one member, dropping only the built-in filter names the host reports
* as unknown and retrying.
*
* Resolving the filter against the registry view ({@link memberToolFilter})
* only covers hosts that expose one. A rejected filter still leaves the member
* without a session for the lifetime of the team, so the start must survive the
* cases that resolution cannot see — no registry view, a name that is known but
* not restrictable, a composition that mounted differently than expected. The
* host names the offenders in its rejection, so the relaxable ones are removed
* and the start retried.
*
* Only `relaxableDeny` names may be dropped, and only from `deny`. The default
* is exactly the built-in captain-only and depth entries (#163/#164); a name an
* owner-declared tool policy contributed is never removed, because silently
* spawning a member with a different filter than the owner declared is contract
* drift, not recovery. Dropping a denied name the host does not register
* changes nothing; dropping an allowed name would loosen the policy, so `allow`
* is never relaxed and the four required coordination tools can never be
* removed.
* @param start - performs one start attempt for the given `toolFilter`.
* @param filter - the filter to attempt first.
* @param relaxableDeny - built-in deny names the retry may drop.
* @returns the started member.
*/
async function startMemberWithLenientFilter(start, filter, relaxableDeny = BUILTIN_DENY_TOOLS) {
	const current = {
		...filter.allow === void 0 ? {} : { allow: [...filter.allow] },
		deny: [...filter.deny]
	};
	for (;;) try {
		return await start(current);
	} catch (error) {
		const unknown = unknownToolNames(error);
		if (unknown.length === 0) throw error;
		const droppable = unknown.filter((name) => relaxableDeny.includes(name) && current.deny.includes(name));
		if (droppable.length === 0) throw error;
		current.deny = current.deny.filter((name) => !droppable.includes(name));
	}
}
/** Targeted recursive cancellation renamed with the unified activation manager. */
async function drainMemberChildren(runtime, parent, ids) {
	const host = runtime;
	const drain = host.drainChildren ?? host.drainContinuableChildren;
	if (typeof drain !== "function") return unsupported("missing targeted child drain");
	await drain.call(runtime, parent, ids);
}
//#endregion
//#region src/integrations/metasteer-teams/events.ts
/** Event types already reported as unsupported, to avoid repetitive logs. */
const skippedEventTypes = /* @__PURE__ */ new Set();
/**
* Append one MetasteerTeams event to a Session, containing failures (a broken
* durable record must never break team tool execution).
* @param ctx - the plugin context (for logging).
* @param session - the session to record into (the captain's, normally).
* @param type - the event type.
* @param data - the event payload.
*/
function appendTeamEvent(ctx, session, type, data) {
	if (dshSession.KNOWN_SESSION_EVENT_TYPES?.has(type) !== true) {
		if (!skippedEventTypes.has(type)) {
			skippedEventTypes.add(type);
			ctx.logger.debug(`metasteer-teams: session event "${type}" omitted because this harness does not recognize it`);
		}
		return;
	}
	try {
		session.append(type, data);
	} catch (error) {
		ctx.logger.warn(`metasteer-teams: session record failed after ${type}: ${String(error)}`);
	}
}
/**
* Resolve the captain's live Session for event recording. The captain agent
* may be offline (its team outlives the session), in which case the caller's
* own session is used as the fallback record target.
* @param ctx - the plugin context (injects `agents`).
* @param captainSessionId - the captain's durable session id.
* @param fallback - the calling agent's session, used when the captain is not live.
* @returns the session to record into.
*/
function captainSessionOf(ctx, captainSessionId, fallback) {
	return ctx.agents.get(captainSessionId)?.session ?? fallback;
}
//#endregion
//#region src/integrations/metasteer-teams/types.ts
/** Statuses after which a task can no longer be claimed or worked on. */
const TERMINAL_TASK_STATUSES = [
	"completed",
	"failed",
	"cancelled"
];
const TASK_KINDS = [
	"requirements",
	"implementation",
	"verification",
	"review",
	"repair",
	"integration",
	"work"
];
const REVIEW_VERDICTS = [
	"pass",
	"needs_revision",
	"reject"
];
const FINDING_SEVERITIES = [
	"low",
	"medium",
	"high",
	"blocker"
];
//#endregion
//#region src/integrations/metasteer-teams/quality-gates.ts
/**
* Pure quality-gate rules: contracts, path audit, completion, follow-up,
* coverage, and resume. Tools and persistence call these; they do not I/O.
* @module metasteer-teams/quality-gates
*/
const QUALITY_KINDS = [
	"requirements",
	"implementation",
	"verification",
	"review",
	"repair",
	"integration"
];
const WRITE_KINDS = ["implementation", "repair"];
const OPEN_STATUSES = [
	"pending",
	"claimed",
	"in_progress"
];
const DEFAULT_REVIEW_POLICY = {
	requirementsMinRounds: 1,
	requirementsMaxRounds: 4,
	codeMaxRounds: 3,
	maxRepairAttempts: 2
};
const DEFAULT_REVIEW_ACCEPTANCE = ["The latest implementation meets the user goal", "No unresolved blocker or high findings"];
const DEFAULT_REVIEW_OBJECTIVE = "Review whether the latest implementation satisfies the user goal";
const GATE_TEST_CONTRACT = /needs[_ ]revision|拒绝路径|verdict\s*=\s*needs_revision|cannot complete|不能完成|触发拒绝/iu;
function taskKindOf(task) {
	return task?.kind ?? "work";
}
function isQualityKind(kind) {
	return kind !== void 0 && kind !== "work" && QUALITY_KINDS.includes(kind);
}
function resolveReviewPolicy(policy) {
	return {
		...DEFAULT_REVIEW_POLICY,
		...policy,
		requirementsMinRounds: policy?.requirementsMinRounds ?? DEFAULT_REVIEW_POLICY.requirementsMinRounds,
		requirementsMaxRounds: policy?.requirementsMaxRounds ?? DEFAULT_REVIEW_POLICY.requirementsMaxRounds,
		codeMaxRounds: policy?.codeMaxRounds ?? DEFAULT_REVIEW_POLICY.codeMaxRounds,
		maxRepairAttempts: policy?.maxRepairAttempts ?? DEFAULT_REVIEW_POLICY.maxRepairAttempts
	};
}
function isReviewPolicy(value) {
	if (value === void 0) return true;
	if (!isRecord$1(value)) return false;
	const numbers = [
		"requirementsMinRounds",
		"requirementsMaxRounds",
		"codeMaxRounds",
		"maxRepairAttempts"
	];
	for (const key of numbers) {
		const item = value[key];
		if (item === void 0) continue;
		if (!Number.isSafeInteger(item) || item < 1) return false;
	}
	if ((value["requirementsMinRounds"] ?? DEFAULT_REVIEW_POLICY.requirementsMinRounds) > (value["requirementsMaxRounds"] ?? DEFAULT_REVIEW_POLICY.requirementsMaxRounds)) return false;
	if (value["requiredReviewers"] !== void 0) {
		if (!Array.isArray(value["requiredReviewers"])) return false;
		if (!value["requiredReviewers"].every((item) => typeof item === "string" && item.trim() !== "")) return false;
	}
	const allowed = /* @__PURE__ */ new Set([...numbers, "requiredReviewers"]);
	return Object.keys(value).every((key) => allowed.has(key));
}
/** Normalize a workspace-relative POSIX path. `undefined` means illegal. */
function normalizeWorkspacePath(path) {
	if (typeof path !== "string") return void 0;
	const trimmed = path.trim();
	if (trimmed === "") return void 0;
	if (trimmed.startsWith("~") || /^[A-Za-z]:/.test(trimmed)) return void 0;
	const posix = trimmed.replaceAll("\\", "/");
	if (posix.startsWith("/")) return void 0;
	const parts = [];
	for (const part of posix.split("/")) {
		if (part === "" || part === ".") continue;
		if (part === "..") return void 0;
		parts.push(part);
	}
	return parts.join("/");
}
function pathMatchesScope(path, pattern) {
	const normalizedPath = normalizeWorkspacePath(path);
	if (normalizedPath === void 0) return false;
	const rawPattern = pattern.trim().replaceAll("\\", "/");
	if (rawPattern.startsWith("~") || rawPattern.startsWith("/") || /^[A-Za-z]:/.test(rawPattern)) return false;
	const directory = rawPattern.endsWith("/");
	const normalizedPattern = normalizeWorkspacePath(rawPattern);
	if (normalizedPattern === void 0) {
		if (directory && (rawPattern === "./" || rawPattern === "/" || rawPattern === ".")) return true;
		return false;
	}
	if (directory || rawPattern === "./" || rawPattern === ".") {
		if (normalizedPattern === "") return true;
		return normalizedPath === normalizedPattern || normalizedPath.startsWith(`${normalizedPattern}/`);
	}
	return normalizedPath === normalizedPattern;
}
/**
* Paths no quality contract may claim: version control, harness/plugin state,
* secrets and private keys. Exported because the completion gate and contract
* generation (including the artifact reader that must not walk into
* `.metasteer-teams/`, `secrets/` or `.env*`) have to share exactly one predicate.
*/
function isDefaultExcludedPath(path) {
	const normalized = normalizeWorkspacePath(path);
	if (normalized === void 0) return false;
	const segments = normalized.split("/");
	const base = segments[segments.length - 1] ?? "";
	if (segments[0] === ".git" || segments[0] === ".dsh" || segments[0] === ".metasteer-teams") return true;
	if (base === ".env" || base.startsWith(".env.")) return true;
	if (segments.includes("secrets")) return true;
	if (base.startsWith("id_rsa")) return true;
	return false;
}
function isDefaultExcluded(path) {
	return isDefaultExcludedPath(path);
}
function classifyChangedPath(path, inScope = [], outOfScope = []) {
	if (normalizeWorkspacePath(path) === void 0) return "illegal";
	if (isDefaultExcluded(path)) return "out_of_scope";
	if (outOfScope.some((pattern) => pathMatchesScope(path, pattern))) return "out_of_scope";
	if (inScope.some((pattern) => pathMatchesScope(path, pattern))) return "in_scope";
	return "undeclared";
}
function inScopeOverlap(left, right) {
	if (left === void 0 || right === void 0) return [];
	const hits = [];
	for (const a of left) for (const b of right) if (pathMatchesScope(a, b) || pathMatchesScope(b, a) || a === b) {
		if (!hits.includes(a)) hits.push(a);
	}
	return hits;
}
function nonemptyString$1(value) {
	return typeof value === "string" && value.trim() !== "";
}
function nonemptyStringList(value) {
	return Array.isArray(value) && value.length > 0 && value.every(nonemptyString$1);
}
function dependencyClosureContains(tasks, dependencies, targetId) {
	const byId = new Map(tasks.map((task) => [task.id, task]));
	const pending = [...dependencies];
	const visited = /* @__PURE__ */ new Set();
	while (pending.length > 0) {
		const id = pending.pop();
		if (id === void 0 || visited.has(id)) continue;
		if (id === targetId) return true;
		visited.add(id);
		pending.push(...byId.get(id)?.dependencies ?? []);
	}
	return false;
}
function validateCreateTask(team, input) {
	const kind = input.kind ?? "work";
	if (!TASK_KINDS.includes(kind)) return {
		ok: false,
		error: `unknown task kind "${String(kind)}"`
	};
	if (team.halted === true) {
		const reason = input.resumeReason?.trim() ?? "";
		if (input.resume !== true || reason === "") return {
			ok: false,
			error: "team is halted; resume with a non-empty reason before create_task"
		};
	}
	if (isQualityKind(kind)) {
		if (!nonemptyString$1(input.objective)) return {
			ok: false,
			error: `${kind} tasks require a non-empty objective`
		};
		if (!nonemptyStringList(input.acceptance)) return {
			ok: false,
			error: `${kind} tasks require at least one acceptance criterion`
		};
	}
	if (WRITE_KINDS.includes(kind)) {
		if (!nonemptyStringList(input.inScope)) return {
			ok: false,
			error: `${kind} tasks require a non-empty inScope`
		};
		if (!nonemptyStringList(input.verify)) return {
			ok: false,
			error: `${kind} tasks require a non-empty verify list`
		};
	}
	if (kind === "review") {
		if (!nonemptyString$1(input.reviewedTaskId)) return {
			ok: false,
			error: "review tasks require reviewedTaskId"
		};
		if (!team.tasks.some((item) => item.id === input.reviewedTaskId)) return {
			ok: false,
			error: `reviewed task "${input.reviewedTaskId}" does not exist`
		};
	}
	if (kind === "repair") {
		if (!nonemptyString$1(input.sourceTaskId) || !nonemptyStringList(input.sourceFindingIds)) return {
			ok: false,
			error: "repair tasks require sourceTaskId and at least one sourceFindingId"
		};
		if (!team.tasks.some((item) => item.id === input.sourceTaskId)) return {
			ok: false,
			error: `source task "${input.sourceTaskId}" does not exist`
		};
		const duplicate = team.tasks.find((item) => taskKindOf(item) === "repair" && OPEN_STATUSES.includes(item.status) && item.sourceTaskId === input.sourceTaskId && findingKey(item.sourceFindingIds ?? []) === findingKey(input.sourceFindingIds ?? []));
		if (duplicate !== void 0) return {
			ok: false,
			error: `repair task ${duplicate.id} already covers these findings; use that task instead of creating duplicate work`
		};
	}
	const dependencies = input.dependencies ?? [];
	for (const dependency of dependencies) {
		const upstream = team.tasks.find((item) => item.id === dependency);
		if (upstream === void 0) return {
			ok: false,
			error: `dependency "${dependency}" does not exist`
		};
		if ((kind === "repair" || kind === "review") && (upstream.status === "failed" || upstream.status === "cancelled")) return {
			ok: false,
			error: `${kind} must not depend on ${upstream.status} task "${dependency}"`
		};
	}
	if (WRITE_KINDS.includes(kind) && nonemptyStringList(input.inScope)) for (const other of team.tasks) {
		if (!WRITE_KINDS.includes(taskKindOf(other))) continue;
		if (!OPEN_STATUSES.includes(other.status)) continue;
		if (dependencies.includes(other.id) || other.dependencies.includes("pending-new")) continue;
		if (dependencies.includes(other.id)) continue;
		const overlap = inScopeOverlap(input.inScope, other.inScope);
		if (overlap.length > 0) return {
			ok: false,
			error: `inScope overlaps ${other.id} at ${overlap.join(", ")}; serialize these tasks or split the paths`
		};
	}
	if (kind === "implementation") {
		const requirements = team.tasks.filter((item) => taskKindOf(item) === "requirements");
		const passed = requirements.some((item) => item.status === "completed" && item.verdict === "pass");
		const behindRequirements = requirements.some((item) => dependencyClosureContains(team.tasks, dependencies, item.id));
		if (requirements.length > 0 && !passed && !behindRequirements) return {
			ok: false,
			error: "implementation must depend on a requirements task until requirements completes with verdict=pass"
		};
	}
	return {
		ok: true,
		kind,
		team: team.halted === true && input.resume === true ? {
			...team,
			halted: false,
			haltedAt: void 0
		} : team,
		task: {
			subject: input.subject,
			kind,
			...input.description === void 0 ? {} : { description: input.description },
			...input.assignee === void 0 ? {} : { assignee: input.assignee },
			dependencies,
			...input.round === void 0 ? {} : { round: input.round },
			...input.objective === void 0 ? {} : { objective: input.objective },
			...input.inScope === void 0 ? {} : { inScope: input.inScope },
			...input.outOfScope === void 0 ? {} : { outOfScope: input.outOfScope },
			...input.acceptance === void 0 ? {} : { acceptance: input.acceptance },
			...input.verify === void 0 ? {} : { verify: input.verify },
			...input.deliverables === void 0 ? {} : { deliverables: input.deliverables },
			...input.nonGoals === void 0 ? {} : { nonGoals: input.nonGoals },
			...input.reviewedTaskId === void 0 ? {} : { reviewedTaskId: input.reviewedTaskId },
			...input.sourceTaskId === void 0 ? {} : { sourceTaskId: input.sourceTaskId },
			...input.sourceFindingIds === void 0 ? {} : { sourceFindingIds: input.sourceFindingIds },
			...input.coverageOf === void 0 ? {} : { coverageOf: input.coverageOf }
		}
	};
}
const STATUS_TRANSITIONS = {
	pending: ["claimed", "cancelled"],
	claimed: [
		"in_progress",
		"failed",
		"cancelled"
	],
	in_progress: [
		"completed",
		"failed",
		"cancelled"
	],
	completed: [],
	failed: [],
	cancelled: []
};
function openHighFindings(findings) {
	return (findings ?? []).filter((finding) => finding.resolved !== true && (finding.severity === "high" || finding.severity === "blocker"));
}
function acceptanceCovered(required, results) {
	if (results === void 0) return false;
	const byCriterion = new Map(results.map((item) => [item.criterion, item]));
	if ((required ?? []).every((criterion) => byCriterion.get(criterion)?.status === "passed")) return true;
	return results.length === (required ?? []).length && results.every((item) => item.status === "passed");
}
function verifyCovered(required, results) {
	if (results === void 0) return false;
	const byCommand = new Map(results.map((item) => [item.command, item]));
	if ((required ?? []).every((command) => byCommand.get(command)?.status === "passed")) return true;
	return results.length === (required ?? []).length && results.every((item) => item.status === "passed");
}
function evaluateQualityCompletion(task, update) {
	const nextStatus = update.status;
	if (nextStatus !== void 0 && nextStatus !== task.status) {
		if (!STATUS_TRANSITIONS[task.status].includes(nextStatus)) return {
			ok: false,
			error: `task status cannot move from "${task.status}" to "${nextStatus}"`
		};
	}
	const kind = taskKindOf(task);
	if (kind === "work") return { ok: true };
	const verdict = update.verdict ?? task.verdict;
	const findings = update.findings ?? task.findings;
	if (kind === "review" || kind === "requirements") {
		if (nextStatus === "completed") {
			if (verdict === void 0) return {
				ok: false,
				error: `${kind} cannot complete without verdict=pass`
			};
			if (verdict !== "pass") return {
				ok: false,
				error: `${kind} with verdict=${verdict} cannot complete`
			};
			if (openHighFindings(findings).length > 0) return {
				ok: false,
				error: `${kind} pass cannot leave unresolved high/blocker findings`
			};
		}
		if (nextStatus === "failed" && (verdict === "needs_revision" || verdict === "reject")) {
			if ((findings ?? []).length < 1) return {
				ok: false,
				error: `${kind} ${verdict} requires at least one finding`
			};
		}
		return { ok: true };
	}
	if (kind === "implementation" || kind === "repair" || kind === "verification" || kind === "integration") {
		const commands = update.commandsRun ?? task.commandsRun;
		if (commands?.some((item) => item.status === "failed") === true) {
			if (nextStatus === "completed") return {
				ok: false,
				error: "verify failure must fail the task",
				requiredStatus: "failed"
			};
		}
		if (nextStatus !== "completed") return { ok: true };
		const acceptanceResults = update.acceptanceResults ?? task.acceptanceResults;
		if (acceptanceResults === void 0 || !acceptanceCovered(task.acceptance, acceptanceResults)) return {
			ok: false,
			error: `${kind} completion requires passed acceptanceResults for every acceptance item`
		};
		if (commands === void 0 || !verifyCovered(task.verify, commands)) return {
			ok: false,
			error: `${kind} completion requires a passed commandsRun entry for every verify command`
		};
		if (kind === "implementation" || kind === "repair") {
			const changed = update.changedPaths ?? task.changedPaths;
			if (changed === void 0) return {
				ok: false,
				error: `${kind} completion requires changedPaths`
			};
			for (const path of changed) {
				const classification = classifyChangedPath(path, task.inScope ?? [], task.outOfScope ?? []);
				if (classification !== "in_scope") return {
					ok: false,
					error: `${kind} cannot complete: ${path} is ${classification}`
				};
			}
		}
	}
	return { ok: true };
}
function unresolvedFindings(task) {
	return (task.findings ?? []).filter((finding) => finding.resolved !== true);
}
function findingKey(ids) {
	return [...ids].sort().join(",");
}
/**
* Path-like tokens worth considering as repair-scope candidates. Two shapes:
* slash paths (`src/parser.ts`, `docs/guide.md`) and bare filenames with a
* known code/doc extension (`README.md`, `wc.js`). An optional `:line`
* suffix is tolerated and stripped. The extension allowlist keeps version
* tokens (`v0.1.17`), hex hashes, and prose out of the derived scope.
*/
const REPAIR_SCOPE_PATH_PATTERN = /(?:[A-Za-z0-9_.\-]+(?:\/[A-Za-z0-9_.\-]+)+|[\w.\-]+\.(?:tsx?|jsx?|mjs|cjs|json|md|txt|ya?ml|py|rs|go|java|html?|css|scss|sh|ps1|toml|xml|sql))(?::\d+)?/gu;
const REPAIR_SCOPE_LINE_SUFFIX = /:\d+$/;
/**
* Derive the repair round's inScope from the findings that caused it.
*
* `finding.file` records where the problem was OBSERVED, but the fix often
* targets a different file named in `requiredFix` (docs vs sample data,
* config vs code). Deriving the scope from both keeps the auto-generated
* repair contract satisfiable; deriving from `file` alone can produce a
* contract where the acceptance ("edit README.md") names a path the scope
* forbids, so no honest completion exists and the repair dead-locks.
*
* Absolute and otherwise illegal paths are dropped (they can never match
* workspace-relative scope patterns anyway), and so are paths the completion
* gate refuses by default (`secrets/` segments, `.env*`, `.git`, `.dsh`,
* `id_rsa*` — issue #183). `classifyChangedPath` checks that default-exclusion
* set BEFORE inScope, so collecting such a path here would generate a contract
* that demands an edit the gate calls `out_of_scope`: no honest completion
* exists and the repair burns its rounds. Contract generation and the
* completion gate must agree; the exemption channel stays the user-configured
* outOfScope list, never a reviewer's finding.
*
* When nothing legal remains, the source task's own inScope is kept as the
* fallback. Over-inclusion is accepted otherwise: inScope is an audit upper
* bound, and the requiredFix text still tells the implementer what to touch.
* Keep every remaining derived path until the generator resolves inherited
* exclusions; filtering those first would silently discard a required fix
* target.
*/
function repairScopeFromFindings(findings, fallback) {
	const derived = [];
	for (const finding of findings) for (const path of findingDerivedPaths(finding)) {
		if (isDefaultExcludedPath(path) || derived.includes(path)) continue;
		derived.push(path);
	}
	return derived.length > 0 ? derived : fallback === void 0 ? void 0 : [...new Set(fallback)];
}
/**
* Every workspace-relative path one finding names, before any exclusion rule:
* the observed file plus the fix targets referenced by `requiredFix`.
*/
function findingDerivedPaths(finding) {
	const paths = [];
	const push = (raw) => {
		const normalized = normalizeWorkspacePath(raw.replace(REPAIR_SCOPE_LINE_SUFFIX, ""));
		if (normalized === void 0 || paths.includes(normalized)) return;
		paths.push(normalized);
	};
	if (nonemptyString$1(finding.file)) push(finding.file);
	for (const match of finding.requiredFix.matchAll(REPAIR_SCOPE_PATH_PATTERN)) push(match[0]);
	return paths;
}
/**
* Findings whose every cited path is default-excluded. They cannot become an
* honest repair contract (see {@link repairScopeFromFindings}), so they are
* surfaced to the captain instead of silently disappearing or dead-locking a
* member. A finding that names no path at all is NOT excluded: it simply falls
* back to the judged task's own scope, exactly as before.
*/
function excludedFindingsOf(findings, pathExists) {
	return findings.filter((finding) => {
		const paths = findingDerivedPaths(finding);
		if (paths.length === 0) return false;
		const own = normalizeWorkspacePath(finding.file ?? "");
		return paths.every((path) => {
			if (isDefaultExcludedPath(path)) return true;
			if (pathExists === void 0 || path === own) return false;
			return !pathExists(path);
		});
	});
}
const AMENDABLE_CONTRACT_FIELDS = [
	"objective",
	"acceptance",
	"verify",
	"inScope",
	"outOfScope"
];
/**
* Controlled contract amendment (the pure rule; tooling keeps it
* captain-only). When a quality contract is wrong — a verify command that
* cannot pass, an inScope that forbids the file the objective names — the
* worker has no honest completion and either dead-locks or games the gate.
* Instead the captain may fix the contract mid-flight: every amendment is
* recorded on the task as a {@link TaskRevision} (previous values + reason),
* and once a review/requirements task has passed judgment on this task the
* contract is frozen. Amendments replace whole fields (lists are full
* replacements, not deltas); the implementer re-reads the amended contract
* before its next quality gate. Completion gates need no special casing:
* they read the task's current fields, so they naturally evaluate the
* amended contract.
*/
function amendTaskContract(team, task, input, by, reason) {
	if (!nonemptyString$1(by)) return {
		ok: false,
		error: "contract amendment requires a non-empty author identity"
	};
	if (!nonemptyString$1(reason)) return {
		ok: false,
		error: "contract amendment requires a non-empty reason"
	};
	if (TERMINAL_TASK_STATUSES.includes(task.status)) return {
		ok: false,
		error: `task ${task.id} is ${task.status}; terminal contracts are immutable`
	};
	if (taskKindOf(task) === "work") return {
		ok: false,
		error: `task ${task.id} has kind=work and no contract to amend`
	};
	if (!AMENDABLE_CONTRACT_FIELDS.some((field) => input[field] !== void 0)) return {
		ok: false,
		error: `amendment requires at least one of: ${AMENDABLE_CONTRACT_FIELDS.join(", ")}`
	};
	const next = {};
	const previous = {};
	if (input.objective !== void 0) {
		if (!nonemptyString$1(input.objective)) return {
			ok: false,
			error: "amended objective must be a non-empty string"
		};
		next["objective"] = input.objective;
		previous["objective"] = task.objective;
	}
	for (const field of ["acceptance", "verify"]) {
		const value = input[field];
		if (value === void 0) continue;
		if (!nonemptyStringList(value)) return {
			ok: false,
			error: `amended ${field} must be a non-empty list of non-empty strings`
		};
		next[field] = value;
		previous[field] = task[field];
	}
	for (const field of ["inScope", "outOfScope"]) {
		const value = input[field];
		if (value === void 0) continue;
		if (!nonemptyStringList(value)) return {
			ok: false,
			error: `amended ${field} must be a non-empty list of non-empty strings`
		};
		for (const entry of value) if (normalizeWorkspacePath(entry) === void 0) return {
			ok: false,
			error: `amended ${field} entry "${entry}" is not a workspace-relative path (absolute paths and ".." can never match scope patterns)`
		};
		next[field] = value;
		previous[field] = task[field];
	}
	if (team.tasks.some((item) => (taskKindOf(item) === "review" || taskKindOf(item) === "requirements") && item.reviewedTaskId === task.id && item.verdict === "pass")) return {
		ok: false,
		error: `task ${task.id} already passed review; its contract is frozen`
	};
	const revision = {
		at: Date.now(),
		by,
		reason,
		fields: Object.keys(next),
		previous
	};
	return {
		ok: true,
		revision,
		task: {
			...task,
			...next,
			revisions: [...task.revisions ?? [], revision],
			updatedAt: Date.now()
		}
	};
}
const CAPTAIN_ASSIGNEE = "captain";
const OPEN_FOLLOW_UP_STATUSES = [
	"pending",
	"claimed",
	"in_progress"
];
function schedulableAssignee(preferred, team, forbidden) {
	if (preferred !== void 0 && preferred !== CAPTAIN_ASSIGNEE && preferred !== forbidden) {
		const live = team.members.find((member) => member.name === preferred && member.status !== "removed");
		if (live !== void 0) return live.name;
	}
	return team.members.find((member) => member.status !== "removed" && member.name !== CAPTAIN_ASSIGNEE && member.name !== forbidden)?.name;
}
function countRepairAttempts(team, sourceTaskId, findingIds) {
	const key = findingKey(findingIds);
	return team.tasks.filter((item) => taskKindOf(item) === "repair" && item.sourceTaskId === sourceTaskId && findingKey(item.sourceFindingIds ?? []) === key).length;
}
function hasOpenFollowUp(team, sourceTaskId, findingIds) {
	const key = findingKey(findingIds);
	return team.tasks.some((item) => taskKindOf(item) === "repair" && item.sourceTaskId === sourceTaskId && findingKey(item.sourceFindingIds ?? []) === key && OPEN_FOLLOW_UP_STATUSES.includes(item.status));
}
/** Drop previous-round exclusions that intersect this generated repair's scope. */
function withoutScopeConflicts(outOfScope, inScope) {
	if (outOfScope === void 0) return void 0;
	const conflicting = new Set(inScopeOverlap(outOfScope, inScope ?? []));
	return outOfScope.filter((pattern) => !conflicting.has(pattern));
}
/**
* Line anchors (`file.ts:42`, `deliver.go:503-505`) cannot survive an edit
* anywhere above them, so generated text never asserts one. Callers locate the
* cited code by content anchor instead. Fully anchored numbers (`12:30`, a
* version, a URL port) are left alone.
*/
const LINE_ANCHOR_PATTERN = /(?<!\/\/)(?<=[A-Za-z_./\\-][A-Za-z0-9_./\\-]*):\d+(?:-\d+)?\b/gu;
/** Remove drifting line anchors from generated contract text. */
function stripLineAnchors(text) {
	return text.replaceAll(LINE_ANCHOR_PATTERN, "");
}
/**
* Acceptance items derived from a failed verification: the concrete failures
* the member must resolve. A verification carries no review findings, so the
* generator uses the evidence the task itself recorded.
*/
function verificationFailureAcceptance(closed) {
	const items = [];
	for (const result of closed.acceptanceResults ?? []) if (result.status === "failed") items.push(`Satisfy the failed acceptance item recorded by ${closed.id}: ${stripLineAnchors(result.criterion)}`);
	for (const command of closed.commandsRun ?? []) {
		if (command.status !== "failed") continue;
		items.push(`Make \`${command.command}\` pass (it failed${command.exitCode === void 0 ? "" : ` with exit code ${command.exitCode}`})`);
	}
	if (items.length === 0) items.push(`Resolve what failed in ${closed.id}${closed.output === void 0 ? "" : `: ${closed.output.slice(0, 200)}`}`);
	return items;
}
/**
* What the generator tells the member about a work order it derived from
* someone else's findings. The plugin cannot verify a finding's claims (a
* target count, a symbol that still exists, an action the product supports),
* and says so instead of lending them authority.
*/
function generatedRepairDescription(closed, excluded) {
	const lines = [`Auto-generated repair round derived from the findings of ${closed.id} (${taskKindOf(closed)}).`, "The plugin did not verify the finding text: line numbers were removed because an edit anywhere above them invalidates them, and claims such as a target count, a symbol that still exists, or an action the product supports are the reporter's, not confirmed facts. Locate the cited code by content anchor (symbol, string, call site) and check every acceptance item against the current workspace before editing; if an item is already satisfied or impossible as written, report that instead of forcing a change."];
	if (excluded.length > 0) lines.push(`Excluded from this contract on purpose: ${excluded.map((finding) => finding.file ?? finding.id).join(", ")} — the completion gate refuses those paths by default, so they need a human decision rather than a member edit.`);
	return lines.join(" ");
}
function planQualityFollowUp(team, closed, options = {}) {
	const empty = {
		created: [],
		tasks: []
	};
	const escalate = (reason) => ({
		...empty,
		escalated: true,
		status: "escalated",
		reason
	});
	const kind = taskKindOf(closed);
	if (closed.status !== "failed") return empty;
	if (kind === "review" || kind === "requirements") {
		if (closed.verdict === "reject") return escalate(`${closed.id} returned verdict=reject; automatic repair is not a substitute for a human decision`);
		if (closed.verdict !== "needs_revision") return empty;
	} else if (kind !== "verification") return empty;
	const policy = resolveReviewPolicy(team.reviewPolicy);
	const nextRound = (closed.round ?? 1) + 1;
	const maxRounds = kind === "requirements" ? policy.requirementsMaxRounds : policy.codeMaxRounds;
	if (nextRound > maxRounds) return escalate(`${closed.id} reached the ${kind} round ceiling (${maxRounds}); the loop cannot open round ${nextRound}`);
	if (kind === "requirements") {
		const next = {
			kind: "requirements",
			subject: `requirements-round-${nextRound}`,
			assignee: closed.assignee,
			dependencies: [],
			round: nextRound,
			objective: sanitizeReviewObjective(closed.objective, "Converge remaining open questions"),
			acceptance: sanitizeReviewAcceptance(unresolvedFindings(closed).map((finding) => finding.requiredFix))
		};
		return {
			created: [next],
			tasks: [next]
		};
	}
	const target = reviewedTargetOf(team, closed);
	const sourceId = closed.reviewedTaskId ?? closed.sourceTaskId ?? target?.id;
	if (sourceId === void 0) return empty;
	const source = team.tasks.find((item) => item.id === sourceId);
	const findings = unresolvedFindings(closed);
	const excluded = excludedFindingsOf(findings, options.pathExists);
	const actionable = findings.filter((finding) => !excluded.includes(finding));
	if (findings.length > 0 && actionable.length === 0) return {
		...empty,
		escalated: true,
		status: "escalated",
		reason: `every finding of ${closed.id} cites only default-excluded paths (${excluded.map((finding) => finding.file ?? finding.id).join(", ")}); the completion gate classifies those out_of_scope, so no honest repair contract exists — a human must decide`,
		excludedFindings: excluded.map((finding) => finding.id)
	};
	const findingIds = actionable.map((finding) => finding.id);
	if (hasOpenFollowUp(team, sourceId, findingIds)) return empty;
	if (countRepairAttempts(team, sourceId, findingIds) >= policy.maxRepairAttempts) return escalate(`${sourceId} already used ${policy.maxRepairAttempts} automatic repair attempts for these findings`);
	const repairScope = repairScopeFromFindings(actionable, source?.inScope);
	const verifyCommands = source?.verify ?? closed.verify;
	const implementer = schedulableAssignee(source?.assignee, team);
	const repairDependencies = [sourceId];
	const repair = {
		id: `repair-round-${nextRound}`,
		kind: "repair",
		subject: `repair-round-${nextRound}`,
		description: generatedRepairDescription(closed, excluded),
		assignee: implementer,
		dependencies: repairDependencies,
		round: nextRound,
		objective: source?.objective ?? closed.objective ?? `Fix findings from ${sourceId}`,
		inScope: repairScope,
		outOfScope: withoutScopeConflicts(source?.outOfScope, repairScope),
		verify: verifyCommands,
		acceptance: actionable.length > 0 ? actionable.map((finding) => stripLineAnchors(finding.requiredFix)) : verificationFailureAcceptance(closed),
		sourceTaskId: sourceId,
		sourceFindingIds: findingIds,
		findingSourceTaskIds: [closed.id],
		contractPaths: repairScope
	};
	const checker = schedulableAssignee(closed.assignee !== implementer ? closed.assignee : void 0, team, implementer);
	const recheck = kind === "verification" ? {
		id: `verification-round-${nextRound}`,
		kind: "verification",
		subject: `verification-round-${nextRound}`,
		assignee: checker,
		dependencies: [repair.id ?? `repair-round-${nextRound}`],
		round: nextRound,
		objective: closed.objective ?? `Re-verify ${sourceId} after ${repair.id ?? `repair-round-${nextRound}`}`,
		acceptance: sanitizeReviewAcceptance(closed.acceptance),
		verify: verifyCommands
	} : {
		id: `review-round-${nextRound}`,
		kind: "review",
		subject: `review-round-${nextRound}`,
		assignee: checker,
		dependencies: [repair.id ?? `repair-round-${nextRound}`],
		round: nextRound,
		objective: sanitizeReviewObjective(closed.objective, DEFAULT_REVIEW_OBJECTIVE),
		acceptance: sanitizeReviewAcceptance(closed.acceptance),
		reviewedTaskId: repair.id
	};
	const result = {
		created: [repair, recheck],
		tasks: [repair, recheck]
	};
	if (excluded.length > 0) result.excludedFindings = excluded.map((finding) => finding.id);
	return result;
}
function buildCoverageMatrix(goalItems, tasks) {
	return goalItems.map((goalItem) => {
		const covering = tasks.filter((item) => item.coverageOf?.includes(goalItem));
		const taskIds = covering.map((item) => item.id);
		if (covering.length === 0) return {
			goal_item: goalItem,
			task_ids: taskIds,
			status: "missing"
		};
		if (covering.some((item) => item.status === "failed" || item.status === "cancelled")) return {
			goal_item: goalItem,
			task_ids: taskIds,
			status: "blocked"
		};
		if (covering.every((item) => item.status === "completed")) return {
			goal_item: goalItem,
			task_ids: taskIds,
			status: "passed"
		};
		return {
			goal_item: goalItem,
			task_ids: taskIds,
			status: "in_progress"
		};
	});
}
const VERDICT_KINDS = [
	"review",
	"requirements",
	"verification"
];
/** Kinds whose completion is a verdict about a revision. */
function isVerdictKind(kind) {
	return kind !== void 0 && VERDICT_KINDS.includes(kind);
}
function shortDigest(value) {
	return value === void 0 || value === "" ? "absent" : value.slice(0, 8);
}
/**
* Compare recorded bytes against the bytes on disk now, keeping the path each
* reason belongs to. "Cannot be read" is reported as its own reason: a
* permission error is not a match, and a partial read is not proof of an
* unchanged file.
*/
function artifactDriftDetails(recorded, current) {
	if (recorded === void 0 || recorded.length === 0 || current === void 0) return [];
	const now = new Map(current.map((item) => [item.path, item]));
	const drift = [];
	for (const before of recorded) {
		const after = now.get(before.path);
		if (after === void 0) {
			drift.push({
				path: before.path,
				message: `${before.path} was not in the current workspace snapshot`
			});
			continue;
		}
		if (after.unreadable === true) {
			drift.push({
				path: after.path,
				message: `${after.path} cannot be read now (${after.reason ?? "unknown error"}), so its recorded bytes cannot be confirmed`
			});
			continue;
		}
		if (before.unreadable === true) {
			drift.push({
				path: before.path,
				message: `${before.path} was not readable when this evidence was recorded (${before.reason ?? "unknown error"}), so it never covered those bytes`
			});
			continue;
		}
		if (before.present !== after.present) {
			drift.push({
				path: before.path,
				message: after.present ? `${before.path} was absent when recorded and now exists` : `${before.path} was deleted after it was recorded`
			});
			continue;
		}
		if (before.present && after.present && before.sha256 !== after.sha256) drift.push({
			path: before.path,
			message: `${before.path} changed (sha256 ${shortDigest(before.sha256)} -> ${shortDigest(after.sha256)})`
		});
	}
	return drift;
}
/** Message-only view of {@link artifactDriftDetails}. */
function artifactDrift(recorded, current) {
	return artifactDriftDetails(recorded, current).map((detail) => detail.message);
}
/** A partially enumerated scope is incomplete evidence, never a silent pass. */
function gapDrift(gaps) {
	return (gaps ?? []).map((gap) => `${gap.pattern}: ${gap.reason}`);
}
/**
* The task a verdict is about: an explicit `reviewedTaskId`/`sourceTaskId`
* first, otherwise the implementation/repair this gate depends on.
*/
function reviewedTargetOf(team, task) {
	const explicit = task.reviewedTaskId ?? task.sourceTaskId;
	if (explicit !== void 0) {
		const found = team.tasks.find((item) => item.id === explicit);
		if (found !== void 0) return found;
	}
	for (const dependency of task.dependencies) {
		const candidate = team.tasks.find((item) => item.id === dependency);
		if (candidate !== void 0 && (taskKindOf(candidate) === "implementation" || taskKindOf(candidate) === "repair")) return candidate;
	}
}
function bindReviewToRevision(team, task, binding) {
	const target = reviewedTargetOf(team, task);
	if (target === void 0 || binding.artifacts.length === 0) return task;
	const kind = taskKindOf(task);
	return {
		...task,
		...kind === "review" || kind === "requirements" ? { reviewedTaskId: task.reviewedTaskId ?? target.id } : {},
		reviewedAttempt: target.attempt ?? 0,
		reviewedArtifacts: binding.artifacts.map((item) => ({ ...item })),
		...binding.gaps === void 0 || binding.gaps.length === 0 ? {} : { reviewedGaps: binding.gaps.map((gap) => ({ ...gap })) },
		...binding.scope === void 0 || binding.scope.length === 0 ? {} : { reviewedScope: [...binding.scope] },
		...binding.duringDrift === void 0 || binding.duringDrift.length === 0 ? {} : { reviewedDuringDrift: [...binding.duringDrift] }
	};
}
/**
* Scope a verdict must bind: the paths the judged task changed, otherwise the
* scope patterns of its contract (expanded by the caller).
*/
function verdictScopePatterns(team, task) {
	const lineage = verdictLineageTasks(team, task);
	const changed = /* @__PURE__ */ new Set();
	for (const item of lineage) {
		const kind = taskKindOf(item);
		if (kind !== "implementation" && kind !== "repair") continue;
		for (const path of item.changedPaths ?? []) {
			const normalized = normalizeWorkspacePath(path);
			if (normalized !== void 0) changed.add(normalized);
		}
	}
	if (changed.size > 0) return [...changed];
	const scope = /* @__PURE__ */ new Set([...task.inScope ?? [], ...lineage.flatMap((item) => item.inScope ?? [])]);
	if (scope.size > 0) return [...scope];
	return (reviewedTargetOf(team, task)?.deliverables ?? []).map((path) => normalizeWorkspacePath(path)).filter((path) => path !== void 0);
}
/**
* The artifacts a gate transitively judges: follow explicit review/source
* links and dependency edges (a repair records the source it fixes, a
* verification depends on the repair, a review depends on the verification).
*/
function verdictLineageTasks(team, task) {
	const byId = new Map(team.tasks.map((item) => [item.id, item]));
	const visited = /* @__PURE__ */ new Set();
	const queue = [...task.dependencies];
	const explicit = task.reviewedTaskId ?? task.sourceTaskId;
	if (explicit !== void 0) queue.push(explicit);
	const target = reviewedTargetOf(team, task);
	if (target !== void 0 && target.id !== task.id) queue.push(target.id);
	const found = [];
	while (queue.length > 0) {
		const id = queue.shift();
		if (visited.has(id)) continue;
		visited.add(id);
		const item = byId.get(id);
		if (item === void 0) continue;
		found.push(item);
		queue.push(...item.dependencies);
		const link = item.reviewedTaskId ?? item.sourceTaskId;
		if (link !== void 0) queue.push(link);
	}
	return found;
}
/** Scope patterns recorded verdicts bound, for new-file detection. */
function deliveryScopePatterns(team) {
	const patterns = /* @__PURE__ */ new Set();
	for (const task of team.tasks) {
		const kind = taskKindOf(task);
		if (!VERDICT_KINDS.includes(kind) || task.status !== "completed") continue;
		for (const pattern of task.reviewedScope ?? []) patterns.add(pattern);
	}
	return [...patterns];
}
function isDirectoryPattern(pattern) {
	const trimmed = pattern.trim();
	return trimmed.endsWith("/") || trimmed === "." || trimmed === "./";
}
/** Root of the artifact lineage a gate judges (the implementation/repair chain). */
function lineageRoot(team, task) {
	let current = task;
	const visited = /* @__PURE__ */ new Set();
	while (!visited.has(current.id)) {
		visited.add(current.id);
		const nextId = current.reviewedTaskId ?? current.sourceTaskId ?? current.dependencies[0];
		const next = nextId === void 0 ? void 0 : team.tasks.find((item) => item.id === nextId);
		if (next === void 0) break;
		current = next;
	}
	if (current.id === task.id) {
		const kind = taskKindOf(task);
		return kind === "implementation" || kind === "repair" ? task.id : void 0;
	}
	return current.id;
}
const VERDICT_WEIGHT = {
	verification: 1,
	review: 2,
	requirements: 2
};
/**
* Does `candidate` cover `prior`'s evidence? A later sound verdict that either
* depends on the prior gate or judges the same artifact lineage supersedes it,
* so a legitimately changed revision does not block delivery forever behind an
* old snapshot.
*/
function supersedes(team, candidate, prior) {
	if (candidate.id === prior.id || candidate.status !== "completed") return false;
	if ((VERDICT_WEIGHT[taskKindOf(candidate)] ?? 0) < (VERDICT_WEIGHT[taskKindOf(prior)] ?? 0)) return false;
	if (candidate.createdAt < prior.createdAt) return false;
	if (candidate.createdAt === prior.createdAt && (candidate.round ?? 0) <= (prior.round ?? 0)) return false;
	if (dependencyClosureContains(team.tasks, candidate.dependencies, prior.id)) return true;
	const candidateRoot = lineageRoot(team, candidate);
	return candidateRoot !== void 0 && candidateRoot === lineageRoot(team, prior);
}
/** Paths whose current bytes decide whether recorded verdicts and orders hold. */
function deliveryArtifactPaths(team) {
	const paths = /* @__PURE__ */ new Set();
	for (const task of team.tasks) {
		for (const artifact of task.reviewedArtifacts ?? []) paths.add(artifact.path);
		for (const artifact of task.contractSnapshot?.artifacts ?? []) paths.add(artifact.path);
	}
	for (const task of team.tasks) {
		const kind = taskKindOf(task);
		if (!VERDICT_KINDS.includes(kind)) continue;
		if (task.status !== "completed") continue;
		if ((task.reviewedArtifacts?.length ?? 0) > 0) continue;
		for (const changed of reviewedTargetOf(team, task)?.changedPaths ?? []) {
			const normalized = normalizeWorkspacePath(changed);
			if (normalized !== void 0) paths.add(normalized);
		}
	}
	return [...paths];
}
/**
* File mtimes carry sub-millisecond precision while task stamps are whole
* milliseconds, so a file written in the same millisecond as the verdict would
* otherwise read as "modified after". Only a clearly later write counts;
* content digests are exact and need no tolerance.
*/
const MTIME_TOLERANCE_MS = 1;
function verdictDrift(team, item, audit) {
	const issues = [];
	const target = reviewedTargetOf(team, item);
	if (target !== void 0 && item.reviewedAttempt !== void 0 && (target.attempt ?? 0) !== item.reviewedAttempt) issues.push({ message: `${target.id} was re-attempted after this verdict (attempt ${item.reviewedAttempt} -> ${target.attempt ?? 0})` });
	for (const gap of gapDrift(item.reviewedGaps)) issues.push({ message: gap });
	for (const drift of item.reviewedDuringDrift ?? []) issues.push({ message: `the workspace changed while this verdict was being formed (${drift}), so it does not bind a stable revision` });
	const recorded = item.reviewedArtifacts;
	const recordedPaths = new Set((recorded ?? []).map((artifact) => artifact.path));
	for (const pattern of item.reviewedScope ?? []) {
		if (!isDirectoryPattern(pattern)) continue;
		for (const entry of audit.expandedScope ?? []) {
			if (entry.present !== true || recordedPaths.has(entry.path)) continue;
			if (!pathMatchesScope(entry.path, pattern)) continue;
			issues.push({
				path: entry.path,
				message: `${entry.path} appeared under the reviewed scope ${pattern} after the verdict and was never reviewed`
			});
		}
	}
	if (recorded !== void 0 && recorded.length > 0) {
		issues.push(...artifactDriftDetails(recorded, audit.artifacts));
		return issues;
	}
	for (const changed of target?.changedPaths ?? []) {
		const normalized = normalizeWorkspacePath(changed);
		if (normalized === void 0) continue;
		const current = audit.artifacts?.find((artifact) => artifact.path === normalized);
		if (current === void 0) continue;
		if (current.unreadable === true) {
			issues.push({
				path: normalized,
				message: `${normalized} cannot be read now (${current.reason ?? "unknown error"}), so the verdict cannot be confirmed`
			});
			continue;
		}
		if (current.present === true && current.mtimeMs !== void 0 && current.mtimeMs > item.updatedAt + MTIME_TOLERANCE_MS) {
			issues.push({
				path: normalized,
				message: `${normalized} was modified after this verdict closed (file mtime is later than the verdict)`
			});
			continue;
		}
		if (current.present !== true) issues.push({
			path: normalized,
			message: `${normalized} is recorded as changed by ${target?.id ?? "the judged task"} but no longer exists, and no digest was recorded to confirm the verdict`
		});
	}
	return issues;
}
/** A verdict whose evidence is absent altogether cannot be audited at all. */
function unboundVerdict(item) {
	return (item.reviewedArtifacts?.length ?? 0) === 0 && (item.reviewedGaps?.length ?? 0) === 0 && item.reviewedAttempt === void 0;
}
/**
* Audit every completed verdict against the current revision (issue #161).
*
* A drifted review/requirements pass is the delivery evidence itself, so it
* blocks — unless a later sound verdict covers the same lineage, which is the
* normal shape of `pass → repair → new pass` and must converge instead of
* blocking forever behind an old snapshot. A drifted `verification` or a
* superseded pass is reported as a warning: a later repair legitimately
* supersedes it, but never silently. A verdict that predates content binding
* is reported as an unauditable gap rather than being read as a pass over the
* current bytes.
*/
function verdictAuditNotes(team, audit = {}) {
	const notes = [];
	const verdicts = team.tasks.filter((item) => {
		const kind = taskKindOf(item);
		if (!VERDICT_KINDS.includes(kind)) return false;
		if (item.status !== "completed") return false;
		return !((kind === "review" || kind === "requirements") && item.verdict !== "pass");
	});
	const issues = /* @__PURE__ */ new Map();
	for (const item of verdicts) {
		const found = verdictDrift(team, item, audit);
		if (found.length > 0) issues.set(item.id, found);
	}
	const sound = verdicts.filter((item) => !issues.has(item.id) && bindsRecordedRevision(team, item, audit));
	for (const item of verdicts) {
		const kind = taskKindOf(item);
		const found = issues.get(item.id);
		if (found === void 0) {
			if (unboundVerdict(item) && audit.artifacts !== void 0) notes.push({
				taskId: item.id,
				level: "warning",
				message: `${item.id} (${kind}) predates content-bound verdicts and recorded no artifact identity; delivery cannot confirm the current bytes are the revision it judged — re-review to bind them`
			});
			continue;
		}
		const detail = `${item.id} (${kind}) verdict covers a revision that no longer exists: ${found.map((entry) => entry.message).join("; ")}`;
		const covering = sound.find((candidate) => supersedes(team, candidate, item) && coversDrift(team, candidate, item, found));
		if (covering !== void 0) {
			notes.push({
				taskId: item.id,
				level: "warning",
				message: `${detail} — superseded by ${covering.id}, which binds the current bytes`
			});
			continue;
		}
		if (kind === "verification") {
			notes.push({
				taskId: item.id,
				level: "blocker",
				message: `${detail} — re-verify the current bytes; no later sound verdict bound them`
			});
			continue;
		}
		notes.push({
			taskId: item.id,
			level: "blocker",
			message: `${detail} — re-review the current bytes; do not report this revision as verified`
		});
	}
	return notes;
}
/**
* Does this verdict hold a real, complete, still-matching record of the bytes
* it judged? Attempt drift, an incomplete scope, or a workspace that moved
* while the gate was open all disqualify it.
*/
function bindsRecordedRevision(team, item, audit) {
	if ((item.reviewedArtifacts?.length ?? 0) === 0) return false;
	if ((item.reviewedGaps?.length ?? 0) > 0) return false;
	if ((item.reviewedDuringDrift?.length ?? 0) > 0) return false;
	const target = reviewedTargetOf(team, item);
	if (target !== void 0 && item.reviewedAttempt !== void 0 && (target.attempt ?? 0) !== item.reviewedAttempt) return false;
	if (audit.artifacts === void 0) return false;
	return artifactDriftDetails(item.reviewedArtifacts, audit.artifacts).length === 0;
}
/**
* A later verdict clears an older one only when it covers what actually
* drifted: every implicated path must be among the bytes it bound. Reasons
* that name no path (an incomplete scope, a re-attempted target, a workspace
* that moved mid-review) are cleared only by a sound verdict about the same
* target's current attempt.
*/
function coversDrift(team, candidate, prior, drifted) {
	if (drifted.length === 0) return false;
	const bound = new Set((candidate.reviewedArtifacts ?? []).map((artifact) => artifact.path));
	for (const issue of drifted) {
		if (issue.path !== void 0) {
			if (!bound.has(issue.path)) return false;
			continue;
		}
		const candidateTarget = reviewedTargetOf(team, candidate);
		const priorTarget = reviewedTargetOf(team, prior);
		if (candidateTarget === void 0 || priorTarget === void 0 || candidateTarget.id !== priorTarget.id) return false;
		if (candidate.reviewedAttempt !== (candidateTarget.attempt ?? 0)) return false;
		if (lineageRoot(team, candidate) === void 0 || lineageRoot(team, candidate) !== lineageRoot(team, prior)) return false;
	}
	return true;
}
function verdictBindingIssues(team, audit) {
	const blockers = [];
	const warnings = [];
	for (const note of verdictAuditNotes(team, audit)) if (note.level === "blocker") blockers.push(note.message);
	else warnings.push(note.message);
	return {
		blockers,
		warnings
	};
}
/** Staleness of one auto-generated work order against the current workspace. */
function contractStaleness(task, current) {
	const snapshot = task.contractSnapshot;
	if (snapshot === void 0) return [];
	const stale = [];
	for (const gap of gapDrift(snapshot.gaps)) stale.push(`${task.id} work order recorded only partial coverage (${gap}), so a change outside it would not be visible`);
	if (snapshot.artifacts.length === 0 || current === void 0) return stale;
	stale.push(...artifactDrift(snapshot.artifacts, current).map((item) => `${task.id} work order was generated before: ${item}`));
	return stale;
}
/**
* Open auto-generated work orders whose cited bytes moved on (issue #174).
* A repair round's acceptance/inScope is a snapshot of the workspace at
* finding-generation time; every later round invalidates it, and nothing used
* to say so — a member following it literally edits the wrong line or redoes
* work that is already done.
*/
function workOrderWarnings(team, current) {
	if (current === void 0) return [];
	const warnings = [];
	for (const task of team.tasks) {
		if (task.contractSnapshot === void 0) continue;
		if (!OPEN_FOLLOW_UP_STATUSES.includes(task.status)) continue;
		const stale = contractStaleness(task, current);
		if (stale.length === 0) continue;
		warnings.push({
			taskId: task.id,
			message: `${stale.join("; ")}. Its auto-generated acceptance/inScope describe the workspace as it was then: locate the cited code by content anchor, and amend the contract if the target is gone.`
		});
	}
	return warnings;
}
/** Statuses in which a repair still counts as the follow-up of a failed gate. */
const FOLLOW_UP_VISIBLE_STATUSES = [
	"pending",
	"claimed",
	"in_progress",
	"completed"
];
/**
* Does a repair exist that addresses this failed gate's findings? The causal
* link can be recorded three ways, and all of them count: the repair's
* declared source, an explicit dependency edge on the failed gate, or the
* finding ids the repair was opened for (issue #175A — the transcript edge
* used to be invisible to the graph, so delivery reported
* `failed without a follow-up repair` for loops that were already closed).
*/
function hasFollowUpRepair(team, item) {
	if (taskKindOf(item) === "requirements") return team.tasks.some((candidate) => taskKindOf(candidate) === "requirements" && (candidate.round ?? 1) > (item.round ?? 1));
	const findingIds = new Set((item.findings ?? []).map((finding) => finding.id));
	const upstreams = new Set([item.id, item.reviewedTaskId ?? item.sourceTaskId].filter((id) => id !== void 0));
	return team.tasks.some((candidate) => {
		if (taskKindOf(candidate) !== "repair" || !FOLLOW_UP_VISIBLE_STATUSES.includes(candidate.status)) return false;
		if (candidate.sourceTaskId !== void 0 && upstreams.has(candidate.sourceTaskId)) return true;
		if (candidate.dependencies.includes(item.id)) return true;
		if (candidate.findingSourceTaskIds?.includes(item.id) === true) return true;
		return candidate.sourceFindingIds !== void 0 && candidate.sourceFindingIds.some((findingId) => findingIds.has(findingId));
	});
}
/** Failed gates with no follow-up at all: work that genuinely remains. */
function unresolvedGates(team) {
	return team.tasks.filter((item) => isQualityKind(taskKindOf(item)) && item.status === "failed" && !hasFollowUpRepair(team, item));
}
function canDeclareDelivery(team, audit = {}) {
	const blockers = [];
	const warnings = [];
	if (team.phase === "staged") blockers.push("team plan is awaiting approval");
	if (team.halted === true) blockers.push("team is halted");
	if (team.escalated === true) blockers.push("team requires escalation resolution");
	if (team.tasks.length === 0) blockers.push("team has no completed work");
	for (const item of team.tasks.filter((item) => !isQualityKind(taskKindOf(item)))) if (item.status !== "completed" && item.status !== "cancelled") blockers.push(`${item.id} (${taskKindOf(item)}) is not completed`);
	if (team.tasks.length > 0 && team.tasks.every((item) => item.status === "cancelled")) blockers.push("all work was cancelled");
	const quality = team.tasks.filter((item) => isQualityKind(taskKindOf(item)));
	const implementations = quality.filter((item) => taskKindOf(item) === "implementation" || taskKindOf(item) === "repair");
	const reviews = quality.filter((item) => taskKindOf(item) === "review");
	for (const item of quality) {
		const kind = taskKindOf(item);
		if (item.status === "completed") {
			if ((kind === "review" || kind === "requirements") && item.verdict !== "pass") blockers.push(`${item.id} completed without verdict=pass`);
			continue;
		}
		if (item.status === "failed") {
			if (!hasFollowUpRepair(team, item)) blockers.push(`${item.id} failed without a follow-up repair`);
			continue;
		}
		if (item.status === "cancelled") continue;
		blockers.push(`${item.id} (${kind}) is not completed`);
	}
	if (implementations.some((item) => item.status === "completed") && !reviews.some((item) => item.status === "completed" && item.verdict === "pass")) {
		if (!blockers.some((item) => item.includes("review"))) blockers.push("completed implementation has no passing review");
	}
	for (const item of implementations) for (const path of item.changedPaths ?? []) if (classifyChangedPath(path, item.inScope ?? [], item.outOfScope ?? []) !== "in_scope") blockers.push(`${item.id} has unaudited path ${path}`);
	const binding = verdictBindingIssues(team, audit);
	blockers.push(...binding.blockers);
	warnings.push(...binding.warnings);
	if (audit.artifacts !== void 0) warnings.push(...workOrderWarnings(team, audit.artifacts).map((warning) => warning.message));
	const auditGaps = audit.gaps ?? [];
	if (auditGaps.length > 0 && (quality.length > 0 || blockers.length > 0 || audit.artifacts !== void 0)) {
		const shown = auditGaps.slice(0, 3).map((gap) => `${gap.pattern}: ${gap.reason}`);
		const more = auditGaps.length > shown.length ? ` (+${auditGaps.length - shown.length} more)` : "";
		blockers.push(`the current workspace audit is incomplete (${shown.join("; ")}${more}); no recorded verdict can be confirmed over partially enumerated or unreadable artifacts`);
	}
	return {
		ok: blockers.length === 0,
		blockers,
		warnings
	};
}
function resumeTeamState(team, reason) {
	if (!nonemptyString$1(reason)) return {
		ok: false,
		status: "rejected",
		error: "resume requires a non-empty reason"
	};
	if (team.halted !== true) return {
		ok: true,
		status: "already_running",
		team
	};
	return {
		ok: true,
		status: "resumed",
		team: {
			...team,
			halted: false,
			haltedAt: void 0
		}
	};
}
/**
* The durable `findings[].line` contract, shared by the write-side parser
* (`parseFindings`) and the durable validator (`isReviewFinding`) so the two
* cannot drift apart again (issue #188, #105 class).
*/
function isValidFindingLine(value) {
	return Number.isSafeInteger(value) && value >= 0;
}
function isReviewFinding(value) {
	if (!isRecord$1(value)) return false;
	return nonemptyString$1(value["id"]) && FINDING_SEVERITIES.includes(value["severity"]) && nonemptyString$1(value["problem"]) && nonemptyString$1(value["requiredFix"]) && (value["file"] === void 0 || nonemptyString$1(value["file"])) && (value["line"] === void 0 || isValidFindingLine(value["line"])) && (value["resolved"] === void 0 || typeof value["resolved"] === "boolean");
}
function isAcceptanceResult(value) {
	if (!isRecord$1(value)) return false;
	return nonemptyString$1(value["criterion"]) && (value["status"] === "passed" || value["status"] === "failed") && (value["evidence"] === void 0 || typeof value["evidence"] === "string");
}
function isCommandResult(value) {
	if (!isRecord$1(value)) return false;
	return nonemptyString$1(value["command"]) && (value["status"] === "passed" || value["status"] === "failed") && (value["exitCode"] === void 0 || Number.isSafeInteger(value["exitCode"])) && (value["evidence"] === void 0 || typeof value["evidence"] === "string");
}
function isTaskRevision(value) {
	if (!isRecord$1(value)) return false;
	return Number.isSafeInteger(value["at"]) && nonemptyString$1(value["by"]) && nonemptyString$1(value["reason"]) && nonemptyStringList(value["fields"]) && isRecord$1(value["previous"]);
}
function isArtifactDigest(value) {
	if (!isRecord$1(value)) return false;
	if (!nonemptyString$1(value["path"]) || normalizeWorkspacePath(value["path"]) === void 0) return false;
	if (typeof value["present"] !== "boolean") return false;
	if (value["sha256"] !== void 0 && !(typeof value["sha256"] === "string" && /^[0-9a-f]{64}$/u.test(value["sha256"]))) return false;
	if (value["size"] !== void 0 && !(Number.isSafeInteger(value["size"]) && value["size"] >= 0)) return false;
	if (value["mtimeMs"] !== void 0 && !(typeof value["mtimeMs"] === "number" && Number.isFinite(value["mtimeMs"]))) return false;
	if (value["unreadable"] !== void 0 && typeof value["unreadable"] !== "boolean") return false;
	if (value["reason"] !== void 0 && !nonemptyString$1(value["reason"])) return false;
	if (value["present"] === true && value["sha256"] === void 0) return false;
	return true;
}
function isArtifactScopeGap(value) {
	return isRecord$1(value) && nonemptyString$1(value["pattern"]) && nonemptyString$1(value["reason"]);
}
function isArtifactSnapshot(value) {
	if (!isRecord$1(value)) return false;
	if (!Number.isSafeInteger(value["at"]) || value["at"] < 0) return false;
	if (!Array.isArray(value["artifacts"]) || !value["artifacts"].every(isArtifactDigest)) return false;
	return value["gaps"] === void 0 || Array.isArray(value["gaps"]) && value["gaps"].length > 0 && value["gaps"].every(isArtifactScopeGap);
}
const BLANK_SENSITIVE_STRING_FIELDS = [
	"objective",
	"reviewedTaskId",
	"sourceTaskId"
];
const BLANK_SENSITIVE_STRING_LIST_FIELDS = [
	"inScope",
	"outOfScope",
	"acceptance",
	"verify",
	"deliverables",
	"nonGoals",
	"changedPaths",
	"sourceFindingIds",
	"coverageOf"
];
/**
* Normalize blank optional task fields to omitted ("blank means absent").
* Blank string scalars are deleted; string lists have blank entries filtered
* out, and a list that only contained blanks is omitted entirely. Non-blank
* values and every other field are passed through untouched, so durable-state
* validation stays strict.
*/
function normalizeBlankOptionalTaskFields(task) {
	const next = { ...task };
	for (const key of BLANK_SENSITIVE_STRING_FIELDS) {
		const value = next[key];
		if (typeof value === "string" && value.trim() === "") delete next[key];
	}
	for (const key of BLANK_SENSITIVE_STRING_LIST_FIELDS) {
		const value = next[key];
		if (!Array.isArray(value)) continue;
		const kept = value.filter((item) => !(typeof item === "string" && item.trim() === ""));
		if (kept.length === value.length) continue;
		if (kept.length === 0) delete next[key];
		else next[key] = kept;
	}
	return normalizeSentinelNumericTaskFields(next);
}
/**
* Numeric task fields whose durable contract is a bounded range, paired with
* their minimum (`Number.isSafeInteger` plus the lower bound). Some models
* materialize "no value" as a numeric sentinel (`line: -1`, `round: 0`,
* `reviewedAttempt: -1`) that the write side used to persist verbatim and the
* durable validator then rejected — bricking the whole team on the next read
* (issue #188, #105 class).
*/
const SENTINEL_NUMERIC_TASK_FIELDS = [
	["round", 1],
	["reviewedAttempt", 0],
	["attempt", 0]
];
/**
* Treat an out-of-contract **numeric** sentinel as absent, including
* `findings[].line` (contract: `isValidFindingLine`).
*
* Only numbers are healed. A value of any other type (`round: "oops"`,
* `attempt: {}`, `line: "12"`) is left exactly as written and stays a hard,
* named validation failure, so genuine corruption is never silently swallowed
* while `-1`-style sentinels — the #188 brick — self-heal. Field order, unknown
* fields and every in-range value are preserved.
*/
function normalizeSentinelNumericTaskFields(task) {
	const next = { ...task };
	let changed = false;
	for (const [key, minimum] of SENTINEL_NUMERIC_TASK_FIELDS) {
		const value = next[key];
		if (typeof value !== "number") continue;
		if (Number.isSafeInteger(value) && value >= minimum) continue;
		delete next[key];
		changed = true;
	}
	if (Array.isArray(next["findings"])) {
		let findingsChanged = false;
		const findings = next["findings"].map((finding) => {
			if (!isRecord$1(finding)) return finding;
			const line = finding["line"];
			if (typeof line !== "number" || isValidFindingLine(line)) return finding;
			const cleaned = { ...finding };
			delete cleaned["line"];
			findingsChanged = true;
			return cleaned;
		});
		if (findingsChanged) {
			next["findings"] = findings;
			changed = true;
		}
	}
	return changed ? next : task;
}
function hasValidQualityTaskFields(value) {
	if (value["kind"] !== void 0 && !TASK_KINDS.includes(value["kind"])) return false;
	if (value["verdict"] !== void 0 && !REVIEW_VERDICTS.includes(value["verdict"])) return false;
	if (value["round"] !== void 0 && !(Number.isSafeInteger(value["round"]) && value["round"] >= 1)) return false;
	if (value["objective"] !== void 0 && !nonemptyString$1(value["objective"])) return false;
	if (value["reviewedTaskId"] !== void 0 && !nonemptyString$1(value["reviewedTaskId"])) return false;
	if (value["sourceTaskId"] !== void 0 && !nonemptyString$1(value["sourceTaskId"])) return false;
	if (value["reviewedAttempt"] !== void 0 && !(Number.isSafeInteger(value["reviewedAttempt"]) && value["reviewedAttempt"] >= 0)) return false;
	for (const key of [
		"inScope",
		"outOfScope",
		"acceptance",
		"verify",
		"deliverables",
		"nonGoals",
		"changedPaths",
		"sourceFindingIds",
		"findingSourceTaskIds",
		"coverageOf"
	]) {
		if (value[key] === void 0) continue;
		if (!Array.isArray(value[key]) || !value[key].every(nonemptyString$1)) return false;
	}
	if (value["findings"] !== void 0) {
		if (!Array.isArray(value["findings"]) || !value["findings"].every(isReviewFinding)) return false;
		const ids = value["findings"].map((finding) => finding.id);
		if (new Set(ids).size !== ids.length) return false;
	}
	if (value["acceptanceResults"] !== void 0) {
		if (!Array.isArray(value["acceptanceResults"]) || !value["acceptanceResults"].every(isAcceptanceResult)) return false;
	}
	if (value["commandsRun"] !== void 0) {
		if (!Array.isArray(value["commandsRun"]) || !value["commandsRun"].every(isCommandResult)) return false;
	}
	if (value["supplementalEvidence"] !== void 0 && (!Array.isArray(value["supplementalEvidence"]) || !value["supplementalEvidence"].every(isTaskEvidence))) return false;
	if (value["revisions"] !== void 0) {
		if (!Array.isArray(value["revisions"]) || !value["revisions"].every(isTaskRevision)) return false;
	}
	if (value["reviewedArtifacts"] !== void 0 && (!Array.isArray(value["reviewedArtifacts"]) || !value["reviewedArtifacts"].every(isArtifactDigest))) return false;
	if (value["reviewedGaps"] !== void 0 && (!Array.isArray(value["reviewedGaps"]) || value["reviewedGaps"].length === 0 || !value["reviewedGaps"].every(isArtifactScopeGap))) return false;
	if (value["reviewedScope"] !== void 0 && !nonemptyStringList(value["reviewedScope"])) return false;
	if (value["reviewedDuringDrift"] !== void 0 && !nonemptyStringList(value["reviewedDuringDrift"])) return false;
	if (value["contractSnapshot"] !== void 0 && !isArtifactSnapshot(value["contractSnapshot"])) return false;
	if (value["verdictStartSnapshot"] !== void 0 && !isArtifactSnapshot(value["verdictStartSnapshot"])) return false;
	return true;
}
function isRecord$1(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function looksLikeGateTestContract(value) {
	return typeof value === "string" && GATE_TEST_CONTRACT.test(value);
}
function sanitizeReviewObjective(value, fallback = DEFAULT_REVIEW_OBJECTIVE) {
	if (!nonemptyString$1(value) || looksLikeGateTestContract(value)) return fallback;
	return value.trim();
}
function sanitizeReviewAcceptance(values) {
	const cleaned = (values ?? []).map((item) => item.trim()).filter((item) => item !== "" && !looksLikeGateTestContract(item));
	return cleaned.length > 0 ? cleaned : [...DEFAULT_REVIEW_ACCEPTANCE];
}
function describeQualityLoop(team, audit = {}) {
	const delivery = canDeclareDelivery(team, audit);
	const warnings = [...delivery.warnings];
	if (team.halted === true) return {
		state: "halted",
		halted: true,
		escalated: team.escalated === true,
		deliverable: false,
		summary: "Team is halted. Call metasteer_teams_resume with a reason before creating more work.",
		warnings
	};
	if (delivery.ok) return {
		state: "deliverable",
		halted: false,
		escalated: team.escalated === true,
		deliverable: true,
		summary: `All required work and quality gates passed. The captain may report delivery.${warnings.length === 0 ? "" : ` Warnings: ${warnings.join("; ")}`}`,
		warnings
	};
	if (team.escalated === true) {
		const unresolved = unresolvedGates(team);
		return {
			state: "escalated",
			halted: false,
			escalated: true,
			deliverable: false,
			summary: `Automatic review/repair loop hit its ceiling. The team is still running; do not treat this as halt. Escalate to the user instead of inventing another needs_revision cycle.${unresolved.length === 0 ? "" : ` Genuinely unresolved gates: ${unresolved.map((item) => `${item.id} (${taskKindOf(item)})`).join(", ")}; any failed gate not listed here already has a follow-up repair.`}`,
			warnings
		};
	}
	const open = team.tasks.some((item) => OPEN_STATUSES.includes(item.status));
	return {
		state: open ? "running" : "blocked",
		halted: false,
		escalated: false,
		deliverable: false,
		summary: open ? "Work remains on the shared task list; wait for the scheduler or complete owned tasks." : `Delivery is blocked: ${delivery.blockers.join("; ") || "unresolved quality gates"}.${warnings.length === 0 ? "" : ` Warnings: ${warnings.join("; ")}`}`,
		warnings
	};
}
/** Persisted evidence must remain loadable after process restart. */
function isTaskEvidence(value) {
	if (!isRecord$1(value)) return false;
	return typeof value["at"] === "number" && Number.isFinite(value["at"]) && nonemptyString$1(value["by"]) && Number.isSafeInteger(value["attempt"]) && value["attempt"] >= 0 && (value["attemptId"] === void 0 || nonemptyString$1(value["attemptId"])) && (value["note"] === void 0 || nonemptyString$1(value["note"])) && (value["acceptanceResults"] === void 0 || Array.isArray(value["acceptanceResults"]) && value["acceptanceResults"].every(isAcceptanceResult)) && (value["commandsRun"] === void 0 || Array.isArray(value["commandsRun"]) && value["commandsRun"].every(isCommandResult)) && (value["note"] !== void 0 || Array.isArray(value["acceptanceResults"]) && value["acceptanceResults"].length > 0 || Array.isArray(value["commandsRun"]) && value["commandsRun"].length > 0);
}
/** Append observations without mutating the original result or its completion time. */
function appendTaskEvidence(task, input, by) {
	if (!TERMINAL_TASK_STATUSES.includes(task.status)) throw new Error("supplemental evidence requires a terminal task");
	const stable = (value) => JSON.stringify(value, (_key, item) => typeof item === "object" && item !== null && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);
	for (const key of [
		"status",
		"output",
		"verdict",
		"findings",
		"changedPaths"
	]) if (input[key] !== void 0 && stable(input[key]) !== stable(task[key])) throw new Error(`terminal task ${task.id} is immutable: cannot change ${key}; append evidence with evidence_note, acceptanceResults or commandsRun instead. Do not reclaim or redo completed work.`);
	const prior = (task.supplementalEvidence ?? []).filter((row) => row.by === by && row.attempt === (task.attempt ?? 0) && row.attemptId === task.attemptId);
	const freshItems = (items, existing) => {
		const seen = new Set(existing.map(stable));
		return (items ?? []).filter((item) => {
			const key = stable(item);
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		});
	};
	const acceptanceResults = freshItems(input.acceptanceResults, [...task.acceptanceResults ?? [], ...prior.flatMap((row) => row.acceptanceResults ?? [])]);
	const commandsRun = freshItems(input.commandsRun, [...task.commandsRun ?? [], ...prior.flatMap((row) => row.commandsRun ?? [])]);
	const trimmed = input.evidence_note?.trim();
	const note = trimmed && !prior.some((row) => row.note === trimmed) ? trimmed : void 0;
	if (!note && acceptanceResults.length === 0 && commandsRun.length === 0) return false;
	const entry = {
		at: Date.now(),
		by,
		attempt: task.attempt ?? 0,
		...task.attemptId === void 0 ? {} : { attemptId: task.attemptId },
		...note === void 0 ? {} : { note },
		...acceptanceResults.length === 0 ? {} : { acceptanceResults },
		...commandsRun.length === 0 ? {} : { commandsRun }
	};
	if (!isTaskEvidence(entry)) throw new Error("invalid supplemental evidence");
	task.supplementalEvidence = [...task.supplementalEvidence ?? [], entry];
	return true;
}
/**
* Official optional service access. `ctx.get` is the reflection accessor for a
* service a plugin does not declare in `inject`; a missing service yields
* `undefined` instead of a contract error, and a getter that still refuses is
* contained here.
*/
function optionalService(ctx, name) {
	const get = ctx.get;
	if (typeof get !== "function") return void 0;
	try {
		return get.call(ctx, name);
	} catch {
		return;
	}
}
/** Ancestry this process already resolved for one session. */
const ancestryCache = /* @__PURE__ */ new Map();
/** The live session for one id: resident agent first, then the live session store. */
function liveSession(ctx, id) {
	const branded = id;
	const agent = ctx.agents.get(branded);
	if (agent !== void 0) return agent.session;
	return optionalService(ctx, "sessions")?.get?.(branded);
}
/** Whether one session is a top-level conversation rather than a subagent child. */
function isTopLevelSession(session) {
	return session.header.origin !== "subagent" && (session.header.delegationDepth ?? 0) === 0;
}
/** Durable parent of one session id: the live header, else the stored header. */
async function durableParent(ctx, id) {
	const live = liveSession(ctx, id);
	if (live !== void 0) return live.header.parentSession;
	const persistence = optionalService(ctx, "sessionPersistence");
	try {
		return (await persistence?.stat?.(id))?.header?.parentSession;
	} catch {
		return;
	}
}
/**
* Durable ancestry of one session, nearest first. The calling session's own
* header supplies the first hop; later hops come from resident sessions or
* stored headers, so a fork resolves through sessions that are not loaded.
* @param ctx - the plugin context (injects `agents`).
* @param session - the calling session.
* @returns ancestor session ids, bounded by {@link LINEAGE_MAX_DEPTH}.
*/
async function resolveAncestry(ctx, session) {
	const ancestry = [];
	const seen = /* @__PURE__ */ new Set([session.id]);
	let parent = session.header.parentSession;
	while (parent !== void 0 && ancestry.length < 32 && !seen.has(parent)) {
		seen.add(parent);
		ancestry.push(parent);
		parent = await durableParent(ctx, parent);
	}
	ancestryCache.set(session.id, ancestry);
	return ancestry;
}
/**
* Ancestry resolvable without awaiting: the calling session's durable first
* hop, then resident sessions, then whatever the async resolver cached.
*/
function sessionAncestry(ctx, session) {
	const cached = ancestryCache.get(session.id);
	if (cached !== void 0) return cached;
	const ancestry = [];
	const seen = /* @__PURE__ */ new Set([session.id]);
	let parent = session.header.parentSession;
	while (parent !== void 0 && ancestry.length < 32 && !seen.has(parent)) {
		seen.add(parent);
		ancestry.push(parent);
		parent = liveSession(ctx, parent)?.header.parentSession;
	}
	return ancestry;
}
/** Resolve one session's lead identity synchronously (prompt-assembly path). */
function leadIdentityOf(ctx, session) {
	return {
		sessionId: session.id,
		ancestry: sessionAncestry(ctx, session),
		inheritsLead: isTopLevelSession(session)
	};
}
/** Resolve one session's lead identity durably (authorization paths). */
async function leadIdentityOfAsync(ctx, session) {
	return {
		sessionId: session.id,
		ancestry: await resolveAncestry(ctx, session),
		inheritsLead: isTopLevelSession(session)
	};
}
/** Whether one identity leads (or inherits the lead of) a team's recorded captain. */
function teamLeadMatch(team, lead) {
	const members = team.members ?? [];
	if (members.some((member) => member.id === lead.sessionId)) return false;
	if (team.captainSessionId === lead.sessionId) return true;
	if (!lead.inheritsLead) return false;
	if (members.some((member) => lead.ancestry.includes(member.id))) return false;
	return lead.ancestry.includes(team.captainSessionId);
}
/** Durable {@link sessionLeadsTeam}: resolves the caller's chain through stored headers. */
async function sessionLeadsTeamAsync(ctx, team, sessionId) {
	if (team.members?.some((member) => member.id === sessionId) === true) return false;
	if (team.captainSessionId === sessionId) return true;
	const session = liveSession(ctx, sessionId);
	return session !== void 0 && teamLeadMatch(team, await leadIdentityOfAsync(ctx, session));
}
/**
* Nearest live lead session of a team: the recorded captain while it is
* resident, otherwise the closest live fork descendant of it. Captain-directed
* reports use this so a human working in a fork still receives them, while the
* durable mail record stays addressed to the recorded captain.
* @param ctx - the plugin context (injects `agents`).
* @param team - current team state.
* @returns the live lead agent, or undefined when no lead session is resident.
*/
function nearestLiveLead(ctx, team, live) {
	const exact = ctx.agents.get(team.captainSessionId);
	if (exact !== void 0) return exact;
	let candidates;
	try {
		candidates = live ?? ctx.agents.list();
	} catch {
		return;
	}
	let best;
	let bestDistance = Number.POSITIVE_INFINITY;
	for (const agent of candidates) try {
		const identity = leadIdentityOf(ctx, agent.session);
		if (!teamLeadMatch(team, identity)) continue;
		const distance = identity.ancestry.indexOf(team.captainSessionId);
		if (distance < 0 || distance >= bestDistance) continue;
		best = agent;
		bestDistance = distance;
	} catch {
		continue;
	}
	return best;
}
/**
* Diagnostic note for a caller that matched no team but is a fork, so an
* operator can distinguish "no team exists" from "a team exists that this
* session does not lead".
*/
function forkLineageNote(session) {
	const parent = session.header.parentSession;
	if (parent === void 0) return "";
	return ` (this session is a fork of ${parent}; no active team in this workspace is led by that session or by a lead session in its lineage)`;
}
//#endregion
//#region src/integrations/metasteer-teams/state.ts
/**
* Team state persistence and pure team-logic rules.
*
* State lives on disk under `<workspace>/<stateDir>/<teamId>/`:
* - `team.json` — the durable {@link TeamState} record
* - `inbox/<agentKey>.jsonl` — one JSONL mailbox per agent (`captain` or a
*   member name), mirroring the Claude Code MetasteerTeams mailbox layout
*
* All mutations run through an in-process per-team queue so read-modify-write
* stays serial; `fs/promises` is used directly because the plugin owns this
* bookkeeping (host-plane state, like session persistence) and the abstract
* `fs` service offers no directory deletion.
* @module metasteer-teams/state
*/
/** Mailbox key of the captain. */
const CAPTAIN_KEY = "captain";
/** A crashed live-delivery attempt becomes retryable after this interval. */
const MAILBOX_DELIVERY_LEASE_MS = 6e4;
/** Durable deny-list for MetasteerTeams members that must never be resumed. */
const RETIRED_MEMBERS_FILE = "retired-members.json";
/** In-process per-team mutation queues (promise chains). */
const locks = /* @__PURE__ */ new Map();
const teamWrittenListeners = /* @__PURE__ */ new Set();
/** 注册团队状态写入后的轻量通知；返回取消订阅函数。 */
function onTeamWritten(listener) {
	teamWrittenListeners.add(listener);
	return () => {
		teamWrittenListeners.delete(listener);
	};
}
function notifyTeamWritten(stateRoot, teamId) {
	for (const listener of teamWrittenListeners) try {
		listener(stateRoot, teamId);
	} catch {}
}
/**
* Serialize mutations of one team across the whole process.
* @param key - the team id (or any mutation scope).
* @param fn - the mutation to run exclusively.
* @returns the mutation's result.
*/
async function withTeamLock(key, fn) {
	const previous = locks.get(key) ?? Promise.resolve();
	let release;
	const gate = new Promise((resolve) => {
		release = resolve;
	});
	const tail = previous.then(() => gate);
	locks.set(key, tail);
	await previous;
	try {
		return await fn();
	} finally {
		release();
		if (locks.get(key) === tail) locks.delete(key);
	}
}
/** Longest key emitted before truncating and appending a digest. */
const MAX_KEY_LENGTH = 48;
/** Short stable digest, used to keep otherwise-colliding keys distinct. */
function keyDigest(name) {
	return createHash("sha256").update(name).digest("hex").slice(0, 8);
}
/**
* Fold a free-form name into a safe path/key segment.
*
* Unicode letters and digits survive, so CJK/Cyrillic/Greek names stay
* distinct and readable; everything else — spaces, punctuation, path
* separators, control characters — folds to `-`. An ASCII-only whitelist
* mapped *every* non-Latin name onto one shared fallback, which silently
* merged their mailboxes and rejected the second such member as a duplicate.
*
* A name with no letters or digits at all (pure emoji or punctuation) cannot
* yield a readable key, so it gets a digest rather than a shared constant.
* Over-long names are truncated with a digest appended, so names sharing a
* long prefix stay distinct and the result stays within filesystem limits
* (CJK costs 3 bytes per character in UTF-8).
*
* @param name - any user-supplied name.
* @returns a non-empty key safe as a single path segment.
*/
function sanitizeKey(name) {
	const cleaned = name.normalize("NFC").trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "");
	if (cleaned === "") return `k-${keyDigest(name)}`;
	const points = [...cleaned];
	if (points.length > MAX_KEY_LENGTH) return `${points.slice(0, MAX_KEY_LENGTH).join("")}-${keyDigest(name)}`;
	return cleaned;
}
/**
* Whether `dependencies` are all satisfied (every named task exists and
* completed) for the given task list.
* @param tasks - the team's tasks.
* @param dependencies - task ids the candidate depends on.
* @returns the ids that are still unsatisfied, empty when claimable.
*/
function unsatisfiedDependencies(tasks, dependencies) {
	const byId = new Map(tasks.map((task) => [task.id, task]));
	return dependencies.filter((id) => byId.get(id)?.status !== "completed");
}
/**
* The allowed task status transitions, keyed by current status.
* Terminal statuses have no outgoing transitions.
*/
const TASK_TRANSITIONS = {
	pending: ["claimed", "cancelled"],
	claimed: [
		"in_progress",
		"failed",
		"cancelled"
	],
	in_progress: [
		"completed",
		"failed",
		"cancelled"
	],
	completed: [],
	failed: [],
	cancelled: []
};
/**
* Validate one task status transition.
* @param current - the task's current status.
* @param next - the requested status.
* @returns the transition error, or undefined when allowed.
*/
function transitionError(current, next) {
	if (current === next) return void 0;
	if (!TASK_TRANSITIONS[current].includes(next)) return `task status cannot move from "${current}" to "${next}"`;
}
/** Execution results belong to one attempt; a retry must produce its own evidence. */
function clearAttemptResult(task) {
	task.output = void 0;
	task.verdict = void 0;
	task.findings = void 0;
	task.changedPaths = void 0;
	task.acceptanceResults = void 0;
	task.commandsRun = void 0;
}
/** Activate the task's current generation for one owner and return its capability id. */
function activateTaskAttempt(task, assignee) {
	const attemptId = randomUUID();
	task.status = "claimed";
	task.assignee = assignee;
	task.attemptId = attemptId;
	task.handoffId = void 0;
	task.reassigning = false;
	clearAttemptResult(task);
	task.updatedAt = Date.now();
	return attemptId;
}
/** Start a fresh task generation for one owner. */
function beginTaskAttempt(task, assignee) {
	task.attempt = (task.attempt ?? 0) + 1;
	return activateTaskAttempt(task, assignee);
}
/**
* Revoke the current worker immediately. Clearing its capability makes old
* updates stale; a separate handoff generation serializes async quiescence.
*/
/** Cancel one unfinished task without returning it to the ready pool. */
function cancelUnfinishedTask(task, output) {
	if (TERMINAL_TASK_STATUSES.includes(task.status)) return;
	task.status = "cancelled";
	task.attemptId = void 0;
	task.handoffId = void 0;
	task.reassigning = false;
	if (output !== void 0) task.output = output;
	task.updatedAt = Date.now();
}
function invalidateTaskAttempt(task, nextAssignee, reassigning = false) {
	task.attemptId = void 0;
	task.handoffId = randomUUID();
	task.status = "pending";
	task.assignee = nextAssignee;
	task.reassigning = reassigning;
	clearAttemptResult(task);
	task.updatedAt = Date.now();
}
/**
* Create the team directory structure and the initial team record.
* @param stateRoot - resolved absolute state root directory.
* @param state - the initial team record.
*/
async function createTeamDir(stateRoot, state) {
	const dir = join(stateRoot, state.id);
	await mkdir(join(dir, "inbox"), { recursive: true });
	await atomicWriteText(join(dir, "team.json"), JSON.stringify(state, null, 2));
}
/**
* Read one team record; `undefined` when absent.
* @param stateRoot - resolved absolute state root directory.
* @param teamId - the team's sanitized id.
*/
async function readTeam(stateRoot, teamId) {
	try {
		const raw = await readFile(join(stateRoot, teamId, "team.json"), "utf8");
		const value = JSON.parse(stripLeadingBom(raw));
		const team = coerceTeamState(value, teamId);
		if (team === void 0) throw new Error(`invalid MetasteerTeams state in team "${teamId}": ${describeTeamStateDefect(value, teamId)}`);
		return team;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
		throw error;
	}
}
/**
* Synchronously read one team record while a continuable child is being
* composed. Harness requires child setup contributions to be synchronous;
* this narrow boundary lets a cold-resumed member restore its durable model
* selection before its first request can be published.
* @param stateRoot - resolved absolute state root directory.
* @param teamId - the team's sanitized id.
* @returns the team record, or `undefined` when absent.
*/
function readTeamSync(stateRoot, teamId) {
	try {
		const raw = readFileSync(join(stateRoot, teamId, "team.json"), "utf8");
		const value = JSON.parse(stripLeadingBom(raw));
		const team = coerceTeamState(value, teamId);
		if (team === void 0) throw new Error(`invalid MetasteerTeams state in team "${teamId}": ${describeTeamStateDefect(value, teamId)}`);
		return team;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
		throw error;
	}
}
/**
* Persist one team record (inside the caller's lock).
* @param stateRoot - resolved absolute state root directory.
* @param state - the record to persist.
*/
async function writeTeam(stateRoot, state) {
	await atomicWriteText(join(stateRoot, state.id, "team.json"), JSON.stringify(state, null, 2));
	notifyTeamWritten(stateRoot, state.id);
}
/** Read the durable set of member session ids retired by remove/delete. */
function parseRetiredMemberIds(raw) {
	const parsed = JSON.parse(stripLeadingBom(raw));
	if (!Array.isArray(parsed) || parsed.some((value) => typeof value !== "string" || value === "")) throw new Error("invalid MetasteerTeams retired member index");
	return new Set(parsed);
}
/** Synchronous role hydration before the host's first prompt assembly. */
function readRetiredMemberIdsSync(stateRoot) {
	try {
		return parseRetiredMemberIds(readFileSync(join(stateRoot, RETIRED_MEMBERS_FILE), "utf8"));
	} catch (error) {
		if (error.code === "ENOENT") return /* @__PURE__ */ new Set();
		throw error;
	}
}
async function readRetiredMemberIds(stateRoot) {
	try {
		return parseRetiredMemberIds(await readFile(join(stateRoot, RETIRED_MEMBERS_FILE), "utf8"));
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return /* @__PURE__ */ new Set();
		throw error;
	}
}
/** Atomically add session ids to the durable retired-member deny-list. */
async function recordRetiredMemberIds(stateRoot, memberIds) {
	const additions = memberIds.filter((id) => id !== "");
	if (additions.length === 0) return;
	await withTeamLock(`retired-members:${stateRoot}`, async () => {
		const retired = await readRetiredMemberIds(stateRoot);
		for (const id of additions) retired.add(id);
		await mkdir(stateRoot, { recursive: true });
		await atomicWriteText(join(stateRoot, RETIRED_MEMBERS_FILE), `${JSON.stringify([...retired].sort(), null, 2)}\n`);
	});
}
/**
* Find the team owned by one captain session (at most one per captain).
* @param stateRoot - resolved absolute state root directory.
* @param captainSessionId - the owning session id.
* @param lead - durable lead identity of the calling session, when it may lead
*   through a fork chain; omitted keeps the exact-id contract.
* @returns the team record, or undefined when the captain leads no team.
*/
async function findTeamByCaptain(stateRoot, captainSessionId, lead) {
	let entries;
	try {
		entries = await readdir(stateRoot, { withFileTypes: true });
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
		throw error;
	}
	let found;
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const team = await readTeam(stateRoot, entry.name);
		if (team !== void 0 && (team.captainSessionId === captainSessionId || lead !== void 0 && teamLeadMatch(team, lead))) {
			if (found !== void 0 && found.id !== team.id) throw new Error(`captain session leads multiple active teams ("${found.id}", "${team.id}"); archive one before continuing`);
			found = team;
		}
	}
	return found;
}
/**
* Find the team in which one session is an active participant.
* Captains match `captainSessionId` — including a lead session that inherited
* it through a fork — and members match their durable child session id.
* Removed members no longer have access to team-scoped tools.
* @param stateRoot - resolved absolute state root directory.
* @param agentSessionId - calling captain/member session id.
* @param lead - durable lead identity of the calling session, when available.
* @returns the team record, or undefined when the caller belongs to no team.
*/
async function findTeamByParticipant(stateRoot, agentSessionId, lead) {
	let entries;
	try {
		entries = await readdir(stateRoot, { withFileTypes: true });
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
		throw error;
	}
	let found;
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const team = await readTeam(stateRoot, entry.name);
		if (team !== void 0 && (team.captainSessionId === agentSessionId || lead !== void 0 && teamLeadMatch(team, lead) || team.members.some((member) => member.id === agentSessionId && member.status !== "removed")) && team !== void 0) {
			if (found !== void 0 && found.id !== team.id) throw new Error(`agent session belongs to multiple active teams ("${found.id}", "${team.id}"); the target team is ambiguous`);
			found = team;
		}
	}
	return found;
}
/** Build a fresh message record. */
function createMessage(from, to, content) {
	return {
		id: randomUUID(),
		from,
		to,
		content,
		ts: Date.now()
	};
}
/**
* Append one message to an agent's mailbox (JSONL).
* @param stateRoot - resolved absolute state root directory.
* @param teamId - the team id.
* @param agentKey - `captain` or a member name.
* @param message - the message to append.
*/
async function appendMailbox(stateRoot, teamId, agentKey, message) {
	const file = join(stateRoot, teamId, "inbox", `${sanitizeKey(agentKey)}.jsonl`);
	await mkdir(join(stateRoot, teamId, "inbox"), { recursive: true });
	let existing = "";
	try {
		existing = await readFile(file, "utf8");
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
	}
	const separator = existing !== "" && !existing.endsWith("\n") ? "\n" : "";
	await atomicWriteText(file, `${existing}${separator}${JSON.stringify(message)}\n`);
}
/**
* Read one agent's whole mailbox, oldest first.
* @param stateRoot - resolved absolute state root directory.
* @param teamId - the team id.
* @param agentKey - `captain` or a member name.
* @param onMalformedLine - optional diagnostic hook; malformed records are
* skipped so one manually damaged line cannot make the whole team unreadable.
* @returns the messages, empty when the mailbox does not exist yet.
*/
async function readMailbox(stateRoot, teamId, agentKey, onMalformedLine) {
	const file = join(stateRoot, teamId, "inbox", `${sanitizeKey(agentKey)}.jsonl`);
	try {
		const raw = await readFile(file, "utf8");
		const messages = [];
		for (const [index, rawLine] of raw.split("\n").entries()) {
			const line = stripLeadingBom(rawLine);
			if (line.trim() === "") continue;
			let value;
			try {
				value = JSON.parse(line);
			} catch {
				onMalformedLine?.(index + 1, /* @__PURE__ */ new Error("invalid JSON"));
				continue;
			}
			if (!isTeamMessage(value)) {
				onMalformedLine?.(index + 1, /* @__PURE__ */ new Error("invalid message shape"));
				continue;
			}
			messages.push(value);
		}
		return messages;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
		throw error;
	}
}
/** Read only messages that have not been acknowledged by their recipient. */
async function readUnreadMailbox(stateRoot, teamId, agentKey, onMalformedLine) {
	return (await readMailbox(stateRoot, teamId, agentKey, onMalformedLine)).filter((message) => message.readAt === void 0 && message.discardedAt === void 0);
}
/** Pending delivery is distinct from delivered-but-not-yet-read input. */
async function readPendingMailbox(stateRoot, teamId, agentKey) {
	const now = Date.now();
	return (await readUnreadMailbox(stateRoot, teamId, agentKey)).filter((message) => message.deliveredAt === void 0 && (message.deliveryClaimedAt === void 0 || now - message.deliveryClaimedAt >= MAILBOX_DELIVERY_LEASE_MS));
}
async function mutateMailbox(stateRoot, teamId, agentKey, messageIds, mutate) {
	if (messageIds.length === 0) return;
	const file = join(stateRoot, teamId, "inbox", `${sanitizeKey(agentKey)}.jsonl`);
	let raw;
	try {
		raw = await readFile(file, "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
		throw error;
	}
	const selected = new Set(messageIds);
	await atomicWriteText(file, raw.split("\n").map((rawLine) => {
		const line = stripLeadingBom(rawLine);
		if (line.trim() === "") return rawLine;
		try {
			const value = JSON.parse(line);
			if (!isTeamMessage(value) || !selected.has(value.id)) return rawLine;
			return JSON.stringify(mutate(value));
		} catch {
			return rawLine;
		}
	}).join("\n"));
}
/** Lease selected fallback messages to one delivery path. */
async function claimMailboxDelivery(stateRoot, teamId, agentKey, messageIds) {
	const now = Date.now();
	await mutateMailbox(stateRoot, teamId, agentKey, messageIds, (message) => ({
		...message,
		deliveryClaimedAt: now
	}));
}
/** Release a failed delivery lease so the scheduler can retry it later. */
async function releaseMailboxDelivery(stateRoot, teamId, agentKey, messageIds) {
	await mutateMailbox(stateRoot, teamId, agentKey, messageIds, (message) => {
		const { deliveryClaimedAt: _claimed, ...released } = message;
		return released;
	});
}
/**
* Mark selected durable mailbox records delivered/read while preserving
* malformed lines for diagnostics. Callers serialize this with the team lock.
*/
async function acknowledgeMailbox(stateRoot, teamId, agentKey, messageIds) {
	const now = Date.now();
	await mutateMailbox(stateRoot, teamId, agentKey, messageIds, (message) => {
		const { deliveryClaimedAt: _claimed, ...rest } = message;
		return {
			...rest,
			deliveredAt: message.deliveredAt ?? now,
			readAt: message.readAt ?? now
		};
	});
}
/** Acceptance by Harness is not evidence that a model step consumed input. */
async function markMailboxDelivered(stateRoot, teamId, agentKey, ids) {
	await mutateMailbox(stateRoot, teamId, agentKey, ids, (message) => {
		const { deliveryClaimedAt: _claimed, ...rest } = message;
		return {
			...rest,
			deliveredAt: message.deliveredAt ?? Date.now()
		};
	});
}
async function discardMailboxMessages(stateRoot, teamId, agentKey, ids) {
	await mutateMailbox(stateRoot, teamId, agentKey, ids, (message) => ({
		...message,
		discardedAt: message.discardedAt ?? Date.now()
	}));
}
/** Remove the optional UTF-8 BOM some editors prepend to JSON text. */
function stripLeadingBom(value) {
	return value.charCodeAt(0) === 65279 ? value.slice(1) : value;
}
/** Rename attempts before falling back to a direct overwrite. */
const ATOMIC_RENAME_RETRIES = 3;
/** Pause between rename attempts, giving a briefly-locking owner time to finish. */
const ATOMIC_RENAME_RETRY_DELAY_MS = 50;
/**
* Rename error codes worth retrying before the direct-write fallback. On
* Windows, replacing an existing file whose target is momentarily held open
* without FILE_SHARE_DELETE surfaces as EPERM (or EACCES/EBUSY variants);
* EEXIST/ENOTEMPTY cover other "target busy" edge shapes.
*/
const RETRYABLE_RENAME_CODES = /* @__PURE__ */ new Set([
	"EPERM",
	"EACCES",
	"EBUSY",
	"EEXIST",
	"ENOTEMPTY"
]);
function isRetryableRenameError(error) {
	return error instanceof Error && "code" in error && RETRYABLE_RENAME_CODES.has(error.code ?? "");
}
function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
/**
* Replace `file` with `content`, preferring an atomic same-directory rename of
* an already-written temp file.
*
* On Windows, `rename(tmp, file)` over an existing target throws EPERM while
* any other process keeps the target open without FILE_SHARE_DELETE (editors,
* indexers, antivirus scans, preview panes). By that point the payload has
* already been fully written to the temp file, so a direct overwrite of the
* target is a content-equivalent degraded path: retry the rename a few times
* (transient locks clear quickly), then write the target in place. Every path
* removes the temp file; when both the atomic rename and the direct write
* fail, the combined error surfaces as an {@link AggregateError}.
*
* @returns nothing once the file has been replaced by one of the two paths.
*/
async function replaceFileAtomicOrDirect(temporary, file, content, primitives, options = {}) {
	const retries = options.retries ?? ATOMIC_RENAME_RETRIES;
	const retryDelayMs = options.retryDelayMs ?? ATOMIC_RENAME_RETRY_DELAY_MS;
	for (let attempt = 0;; attempt += 1) try {
		await primitives.rename(temporary, file);
		return;
	} catch (error) {
		if (isRetryableRenameError(error) && attempt < retries) {
			await sleep(retryDelayMs);
			continue;
		}
		let fallbackError;
		try {
			await primitives.writeFile(file, content);
		} catch (writeError) {
			fallbackError = writeError;
		}
		await primitives.remove(temporary).catch(() => void 0);
		if (fallbackError !== void 0) throw new AggregateError([error, fallbackError], `failed to replace "${file}" atomically (${String(error)}) or by direct write (${String(fallbackError)})`);
		return;
	}
}
/**
* Atomically replace one UTF-8 state file from a same-directory temp file,
* degrading to a direct overwrite when the atomic rename cannot proceed
* (see {@link replaceFileAtomicOrDirect} for the Windows EPERM rationale).
*/
async function atomicWriteText(file, content) {
	const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, content, {
			encoding: "utf8",
			flag: "wx"
		});
	} catch (error) {
		await rm(temporary, { force: true }).catch(() => void 0);
		throw error;
	}
	await replaceFileAtomicOrDirect(temporary, file, content, {
		rename: (from, to) => rename(from, to),
		writeFile: (target, payload) => writeFile(target, payload, "utf8"),
		remove: (path) => rm(path, { force: true })
	});
}
/** Whether a parsed JSON value is a plain record. */
function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
/** Whether a value is an optional string. */
function isOptionalString(value) {
	return value === void 0 || typeof value === "string";
}
/** Whether a value is a non-empty (non-blank) string. */
function nonemptyString(value) {
	return typeof value === "string" && value.trim() !== "";
}
/** Whether a value is an absent or non-blank string (a persisted id/name). */
function isOptionalNonBlankString(value) {
	return value === void 0 || typeof value === "string" && value.trim() !== "";
}
/** Whether a value is a non-empty list of non-blank tool names. */
function isToolNameList(value) {
	return Array.isArray(value) && value.length > 0 && value.every((name) => typeof name === "string" && name.trim() !== "");
}
/**
* Validate one persisted effective tool filter (#59). `deny` is part of the
* contract and never empty (the captain-only deny list is always included); an
* `allow` list, when present, is non-empty for the same reason. A wrong-typed
* or empty list is rejected instead of being silently accepted at the durable
* boundary — the same class of drift #188 fixed for team records.
*/
function isMemberToolFilter(value) {
	if (!isRecord(value)) return false;
	const allow = value["allow"];
	const deny = value["deny"];
	if (allow !== void 0 && !isToolNameList(allow)) return false;
	return isToolNameList(deny);
}
/** Whether a value is a finite timestamp/counter number. */
function isFiniteNumber(value) {
	return typeof value === "number" && Number.isFinite(value);
}
/** Validate one member record at the durable JSON boundary. */
function isTeamMember(value) {
	if (!isRecord(value)) return false;
	return typeof value["id"] === "string" && typeof value["name"] === "string" && value["name"].trim() !== "" && isOptionalString(value["role"]) && (value["stopping"] === void 0 || typeof value["stopping"] === "boolean") && isOptionalString(value["provider"]) && isOptionalString(value["model"]) && isOptionalString(value["reasoningEffort"]) && isOptionalString(value["activeProvider"]) && isOptionalString(value["activeModel"]) && isOptionalString(value["spawnError"]) && (value["executionPrompt"] === void 0 || typeof value["executionPrompt"] === "string") && (value["fallback"] === void 0 || isRecord(value["fallback"]) && typeof value["fallback"]["provider"] === "string" && typeof value["fallback"]["model"] === "string") && (value["fallbackActive"] === void 0 || typeof value["fallbackActive"] === "boolean") && isOptionalNonBlankString(value["toolPolicy"]) && (value["toolFilter"] === void 0 || isMemberToolFilter(value["toolFilter"])) && (value["runtimeSetup"] === void 0 || isRecord(value["runtimeSetup"]) && typeof value["runtimeSetup"]["persona"] === "string" && isMemberToolFilter(value["runtimeSetup"]["toolFilter"])) && isFiniteNumber(value["joinedAt"]) && (value["status"] === "idle" || value["status"] === "working" || value["status"] === "removed");
}
/** Validate one task record at the durable JSON boundary. */
function isTeamProfileSnapshot(value) {
	return isRecord(value) && typeof value["name"] === "string" && value["name"].trim() !== "" && isOptionalString(value["description"]) && isOptionalString(value["protocol"]) && (value["executionPrompt"] === void 0 || typeof value["executionPrompt"] === "string") && (value["fallback"] === void 0 || isRecord(value["fallback"]) && typeof value["fallback"]["provider"] === "string" && typeof value["fallback"]["model"] === "string") && (value["taskPlanning"] === void 0 || value["taskPlanning"] === "captain" || value["taskPlanning"] === "seed") && (value["reviewPolicy"] === void 0 || isReviewPolicy(value["reviewPolicy"]));
}
function coerceProfileSnapshot(value) {
	if (typeof value === "string") {
		const name = value.trim();
		return name === "" ? void 0 : { name };
	}
	if (!isRecord(value)) return void 0;
	if (!isTeamProfileSnapshot(value)) return void 0;
	return {
		name: value.name.trim(),
		...value.description === void 0 ? {} : { description: value.description },
		...value.protocol === void 0 ? {} : { protocol: value.protocol },
		...value.taskPlanning === void 0 ? {} : { taskPlanning: value.taskPlanning }
	};
}
function coerceTeamState(value, expectedId) {
	if (!isRecord(value)) return void 0;
	if (value["profile"] !== void 0 && !isTeamProfileSnapshot(value["profile"]) && typeof value["profile"] !== "string") {
		const next = { ...value };
		delete next["profile"];
		value = next;
	} else if (typeof value["profile"] === "string") {
		const upgraded = coerceProfileSnapshot(value["profile"]);
		value = upgraded === void 0 ? (() => {
			const next = { ...value };
			delete next["profile"];
			return next;
		})() : {
			...value,
			profile: upgraded
		};
	}
	if (!isRecord(value) || !Array.isArray(value["tasks"])) return isTeamState(value, expectedId) ? value : void 0;
	const tasks = value["tasks"].map((task) => {
		if (!isRecord(task)) return task;
		const cleaned = normalizeBlankOptionalTaskFields(task);
		if (cleaned["profileSeedId"] !== void 0 && (typeof cleaned["profileSeedId"] !== "string" || cleaned["profileSeedId"].trim() === "")) {
			const next = { ...cleaned };
			delete next["profileSeedId"];
			return next;
		}
		return cleaned;
	});
	const coerced = {
		...value,
		tasks
	};
	return isTeamState(coerced, expectedId) ? coerced : void 0;
}
/**
* Name the first durable defect in a record `coerceTeamState` rejected. Before
* this, a rejected `team.json` surfaced only as
* `invalid MetasteerTeams state in team "x"` — no task, no field, no value — while
* every MetasteerTeams tool (read *and* write) failed at once, leaving an operator
* to bisect the file by hand (issue #188). The detail is computed only on the
* failure path, so the happy path keeps its existing cost.
* @param raw - the parsed record as read from disk, before coercion.
* @param expectedId - the team id the record was read for.
* @returns a `task "t2": findings[0].line -1 must be ...` style detail.
*/
function describeTeamStateDefect(raw, expectedId) {
	if (!isRecord(raw)) return "record must be a JSON object";
	if (!Array.isArray(raw["tasks"])) return raw["tasks"] === void 0 ? "tasks is missing" : `tasks must be an array (got ${typeof raw["tasks"]})`;
	const tasks = raw["tasks"].map((task) => isRecord(task) ? normalizeBlankOptionalTaskFields(task) : task);
	for (const [index, task] of tasks.entries()) {
		if (!isRecord(task)) return `tasks[${index}] must be an object`;
		const label = typeof task["id"] === "string" && task["id"] !== "" ? `task "${task["id"]}"` : `tasks[${index}]`;
		const detail = describeTaskDefect(task);
		if (detail === void 0) continue;
		return `${label}: ${detail}`;
	}
	const ids = tasks.filter(isRecord).map((task) => task["id"]);
	if (ids.some((id) => typeof id !== "string" || id === "")) return "a task id must be a non-empty string";
	const seen = /* @__PURE__ */ new Set();
	for (const id of ids) {
		if (seen.has(id)) return `task "${id}": duplicated task id`;
		seen.add(id);
	}
	if (raw["id"] !== expectedId) return `id ${JSON.stringify(raw["id"])} must equal "${expectedId}"`;
	if (typeof raw["name"] !== "string" || raw["name"].trim() === "") return "name must be a non-empty string";
	if (!isOptionalString(raw["description"])) return "description must be a string";
	if (raw["profile"] !== void 0 && !isTeamProfileSnapshot(raw["profile"])) return "profile is not a valid profile snapshot";
	if (typeof raw["captainSessionId"] !== "string" || raw["captainSessionId"] === "") return "captainSessionId must be a non-empty string";
	if (!isFiniteNumber(raw["createdAt"])) return "createdAt must be a finite number";
	if (!Array.isArray(raw["members"])) return "members must be an array";
	const memberKeys = /* @__PURE__ */ new Set();
	const memberIds = /* @__PURE__ */ new Set();
	for (const [index, member] of raw["members"].entries()) {
		if (!isTeamMember(member)) return `members[${index}] is not a valid member record`;
		const key = sanitizeKey(member.name);
		if (key === "captain") return `members[${index}]: name "${member.name}" is reserved for the captain`;
		if (memberKeys.has(key)) return `members[${index}]: name "${member.name}" is already used by another member`;
		memberKeys.add(key);
		if (member.id === "") continue;
		if (memberIds.has(member.id)) return `members[${index}]: id "${member.id}" is duplicated`;
		memberIds.add(member.id);
	}
	if (!Number.isSafeInteger(raw["taskSeq"]) || raw["taskSeq"] < 0) return "taskSeq must be an integer >= 0";
	if (raw["phase"] !== void 0 && raw["phase"] !== "staged" && raw["phase"] !== "running") return `phase ${JSON.stringify(raw["phase"])} must be "staged" or "running"`;
	if (raw["planReviewState"] !== void 0 && raw["planReviewState"] !== "awaiting_review" && raw["planReviewState"] !== "awaiting_feedback") return `planReviewState ${JSON.stringify(raw["planReviewState"])} is invalid`;
	for (const key of ["approvedAt", "haltedAt"]) if (raw[key] !== void 0 && !isFiniteNumber(raw[key])) return `${key} must be a finite number`;
	if (raw["halted"] !== void 0 && typeof raw["halted"] !== "boolean") return "halted must be a boolean";
	if (raw["reviewPolicy"] !== void 0 && !isReviewPolicy(raw["reviewPolicy"])) return "reviewPolicy is invalid";
	if (raw["escalated"] !== void 0 && typeof raw["escalated"] !== "boolean") return "escalated must be a boolean";
	return "record does not satisfy the durable team contract";
}
/** The first task-contract violation, or `undefined` when the task is valid. */
function describeTaskDefect(task) {
	if (typeof task["id"] !== "string") return "id must be a string";
	if (!isOptionalString(task["profileSeedId"])) return "profileSeedId must be a string";
	if (typeof task["profileSeedId"] === "string" && task["profileSeedId"].trim() === "") return "profileSeedId must not be blank";
	if (typeof task["subject"] !== "string") return "subject must be a string";
	if (!isOptionalString(task["description"])) return "description must be a string";
	if (![
		"pending",
		"claimed",
		"in_progress",
		"completed",
		"failed",
		"cancelled"
	].includes(task["status"])) return `status ${JSON.stringify(task["status"])} is invalid`;
	if (!isOptionalString(task["assignee"])) return "assignee must be a string";
	if (!Array.isArray(task["dependencies"])) return "dependencies must be an array";
	if (!task["dependencies"].every((dependency) => typeof dependency === "string")) return "dependencies must contain only strings";
	if (!isOptionalString(task["output"])) return "output must be a string";
	if (task["attempt"] !== void 0 && !(Number.isSafeInteger(task["attempt"]) && task["attempt"] >= 0)) return `attempt ${JSON.stringify(task["attempt"])} must be an integer >= 0`;
	if (!isOptionalString(task["attemptId"])) return "attemptId must be a string";
	if (!isOptionalString(task["handoffId"])) return "handoffId must be a string";
	if (!isOptionalString(task["handoffFromMemberId"])) return "handoffFromMemberId must be a string";
	if (task["reassigning"] !== void 0 && typeof task["reassigning"] !== "boolean") return "reassigning must be a boolean";
	if (!isFiniteNumber(task["createdAt"])) return "createdAt must be a finite number";
	if (!isFiniteNumber(task["updatedAt"])) return "updatedAt must be a finite number";
	return describeQualityTaskDefect(task);
}
/** Mirror of `hasValidQualityTaskFields`, reporting the first failing field. */
function describeQualityTaskDefect(task) {
	if (task["kind"] !== void 0 && !TASK_KINDS.includes(task["kind"])) return `kind ${JSON.stringify(task["kind"])} is invalid`;
	if (task["verdict"] !== void 0 && !REVIEW_VERDICTS.includes(task["verdict"])) return `verdict ${JSON.stringify(task["verdict"])} is invalid`;
	if (task["round"] !== void 0 && !(Number.isSafeInteger(task["round"]) && task["round"] >= 1)) return `round ${JSON.stringify(task["round"])} must be an integer >= 1`;
	for (const key of [
		"objective",
		"reviewedTaskId",
		"sourceTaskId"
	]) if (task[key] !== void 0 && !nonemptyString(task[key])) return `${key} must be a non-empty string`;
	if (task["reviewedAttempt"] !== void 0 && !(Number.isSafeInteger(task["reviewedAttempt"]) && task["reviewedAttempt"] >= 0)) return `reviewedAttempt ${JSON.stringify(task["reviewedAttempt"])} must be an integer >= 0`;
	for (const key of [
		"inScope",
		"outOfScope",
		"acceptance",
		"verify",
		"deliverables",
		"nonGoals",
		"changedPaths",
		"sourceFindingIds",
		"coverageOf"
	]) {
		const value = task[key];
		if (value === void 0) continue;
		if (!Array.isArray(value)) return `${key} must be an array`;
		const badIndex = value.findIndex((item) => !nonemptyString(item));
		if (badIndex >= 0) return `${key}[${badIndex}] must be a non-empty string`;
	}
	if (task["findings"] !== void 0) {
		const findings = task["findings"];
		if (!Array.isArray(findings)) return "findings must be an array";
		for (const [index, finding] of findings.entries()) {
			const detail = describeFindingDefect(finding);
			if (detail !== void 0) return `findings[${index}].${detail}`;
		}
		const ids = findings.map((finding) => finding.id);
		if (new Set(ids).size !== ids.length) return "findings ids must be unique";
	}
	if (task["acceptanceResults"] !== void 0) {
		const results = task["acceptanceResults"];
		if (!Array.isArray(results)) return "acceptanceResults must be an array";
		for (const [index, result] of results.entries()) {
			if (!isRecord(result)) return `acceptanceResults[${index}] must be an object`;
			if (!nonemptyString(result["criterion"])) return `acceptanceResults[${index}].criterion must be a non-empty string`;
			if (result["status"] !== "passed" && result["status"] !== "failed") return `acceptanceResults[${index}].status must be "passed" or "failed"`;
			if (result["evidence"] !== void 0 && typeof result["evidence"] !== "string") return `acceptanceResults[${index}].evidence must be a string`;
		}
	}
	if (task["commandsRun"] !== void 0) {
		const commands = task["commandsRun"];
		if (!Array.isArray(commands)) return "commandsRun must be an array";
		for (const [index, command] of commands.entries()) {
			if (!isRecord(command)) return `commandsRun[${index}] must be an object`;
			if (!nonemptyString(command["command"])) return `commandsRun[${index}].command must be a non-empty string`;
			if (command["status"] !== "passed" && command["status"] !== "failed") return `commandsRun[${index}].status must be "passed" or "failed"`;
		}
	}
}
/** The first finding-contract violation, or `undefined` when the finding is valid. */
function describeFindingDefect(finding) {
	if (!isRecord(finding)) return "must be an object";
	if (!nonemptyString(finding["id"])) return "id must be a non-empty string";
	if (!FINDING_SEVERITIES.includes(finding["severity"])) return `severity ${JSON.stringify(finding["severity"])} is invalid`;
	if (!nonemptyString(finding["problem"])) return "problem must be a non-empty string";
	if (!nonemptyString(finding["requiredFix"])) return "requiredFix must be a non-empty string";
	if (finding["file"] !== void 0 && !nonemptyString(finding["file"])) return "file must be a non-empty string";
	if (finding["line"] !== void 0 && !isValidFindingLine(finding["line"])) return `line ${JSON.stringify(finding["line"])} must be an integer >= 0 (omit it when there is no line number)`;
	if (finding["resolved"] !== void 0 && typeof finding["resolved"] !== "boolean") return "resolved must be a boolean";
}
function isTeamTask(value) {
	if (!isRecord(value)) return false;
	return typeof value["id"] === "string" && isOptionalString(value["profileSeedId"]) && (value["profileSeedId"] === void 0 || value["profileSeedId"].trim() !== "") && typeof value["subject"] === "string" && isOptionalString(value["description"]) && (value["status"] === "pending" || value["status"] === "claimed" || value["status"] === "in_progress" || value["status"] === "completed" || value["status"] === "failed" || value["status"] === "cancelled") && isOptionalString(value["assignee"]) && Array.isArray(value["dependencies"]) && value["dependencies"].every((dependency) => typeof dependency === "string") && isOptionalString(value["output"]) && (value["attempt"] === void 0 || Number.isSafeInteger(value["attempt"]) && value["attempt"] >= 0) && isOptionalString(value["attemptId"]) && isOptionalString(value["handoffId"]) && isOptionalString(value["handoffFromMemberId"]) && (value["reassigning"] === void 0 || typeof value["reassigning"] === "boolean") && isFiniteNumber(value["createdAt"]) && isFiniteNumber(value["updatedAt"]) && hasValidQualityTaskFields(value);
}
/** Validate the full team record before it can participate in authorization. */
function isTeamState(value, expectedId) {
	if (!isRecord(value)) return false;
	if (!(value["id"] === expectedId && typeof value["name"] === "string" && value["name"].trim() !== "" && isOptionalString(value["description"]) && (value["profile"] === void 0 || isTeamProfileSnapshot(value["profile"])) && typeof value["captainSessionId"] === "string" && value["captainSessionId"] !== "" && isFiniteNumber(value["createdAt"]) && Array.isArray(value["members"]) && value["members"].every(isTeamMember) && Array.isArray(value["tasks"]) && value["tasks"].every(isTeamTask) && Number.isSafeInteger(value["taskSeq"]) && value["taskSeq"] >= 0 && (value["phase"] === void 0 || value["phase"] === "staged" || value["phase"] === "running") && (value["planReviewState"] === void 0 || value["planReviewState"] === "awaiting_review" || value["planReviewState"] === "awaiting_feedback") && (value["approvedAt"] === void 0 || isFiniteNumber(value["approvedAt"])) && (value["halted"] === void 0 || typeof value["halted"] === "boolean") && (value["haltedAt"] === void 0 || isFiniteNumber(value["haltedAt"])) && (value["reviewPolicy"] === void 0 || isReviewPolicy(value["reviewPolicy"])) && (value["escalated"] === void 0 || typeof value["escalated"] === "boolean"))) return false;
	const members = value["members"];
	const tasks = value["tasks"];
	const memberIds = /* @__PURE__ */ new Set();
	const memberKeys = /* @__PURE__ */ new Set();
	for (const member of members) {
		const key = sanitizeKey(member.name);
		if (key === "captain" || memberKeys.has(key)) return false;
		if (member.id !== "") {
			if (memberIds.has(member.id)) return false;
			memberIds.add(member.id);
		}
		memberKeys.add(key);
	}
	const taskIds = /* @__PURE__ */ new Set();
	for (const task of tasks) {
		if (task.id === "" || taskIds.has(task.id)) return false;
		taskIds.add(task.id);
	}
	return true;
}
/** Validate a mailbox record so later rendering cannot crash on `{}`/`null`. */
function isTeamMessage(value) {
	if (!isRecord(value)) return false;
	return typeof value["id"] === "string" && typeof value["from"] === "string" && typeof value["to"] === "string" && typeof value["content"] === "string" && isFiniteNumber(value["ts"]) && (value["deliveryClaimedAt"] === void 0 || isFiniteNumber(value["deliveryClaimedAt"])) && (value["deliveredAt"] === void 0 || isFiniteNumber(value["deliveredAt"])) && (value["readAt"] === void 0 || isFiniteNumber(value["readAt"])) && (value["discardedAt"] === void 0 || isFiniteNumber(value["discardedAt"])) && (value["taskId"] === void 0 || typeof value["taskId"] === "string") && (value["attemptId"] === void 0 || typeof value["attemptId"] === "string") && (value["sourceTaskId"] === void 0 || typeof value["sourceTaskId"] === "string") && (value["sourceAttemptId"] === void 0 || typeof value["sourceAttemptId"] === "string") && (value["sourceTaskStatus"] === void 0 || [
		"pending",
		"claimed",
		"in_progress",
		"completed",
		"failed",
		"cancelled"
	].includes(value["sourceTaskStatus"]));
}
/**
* `rename` with the same transient retry policy as the state-file atomic
* write, for paths (like archiving a whole team directory) where there is no
* content-equivalent direct-write degradation on Windows. A short-lived
* delete-sharing lock on any file below the renamed path is retried a few
* times before the error propagates.
* @param from - source path.
* @param to - destination path.
*/
async function renameWithRetry(from, to) {
	for (let attempt = 0;; attempt += 1) try {
		await rename(from, to);
		return;
	} catch (error) {
		if (isRetryableRenameError(error) && attempt < ATOMIC_RENAME_RETRIES) {
			await sleep(ATOMIC_RENAME_RETRY_DELAY_MS);
			continue;
		}
		throw error;
	}
}
/**
* Archive a team instead of deleting it: the whole directory (team.json with
* tasks and dependency graph, plus the mailboxes) moves under
* `<stateRoot>/archive/<teamId>/` so later sessions can review how tasks were
* planned and rebuild dependency relationships. The archive directory has no
* team.json of its own, so the live activity scan skips it naturally.
* @param stateRoot - resolved absolute state root directory.
* @param teamId - the team id.
*/
async function archiveTeamDir(stateRoot, teamId) {
	const archiveRoot = join(stateRoot, "archive");
	await mkdir(archiveRoot, { recursive: true });
	const source = join(stateRoot, teamId);
	const target = join(archiveRoot, teamId);
	const previous = join(archiveRoot, `.${teamId}.previous-${randomUUID()}`);
	let displaced = false;
	try {
		await renameWithRetry(target, previous);
		displaced = true;
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
	}
	try {
		await renameWithRetry(source, target);
	} catch (error) {
		if (displaced) try {
			await renameWithRetry(previous, target);
		} catch (restoreError) {
			throw new AggregateError([error, restoreError], `failed to archive team "${teamId}" and restore its previous archive`);
		}
		throw error;
	}
	if (displaced) await rm(previous, {
		recursive: true,
		force: true
	}).catch(() => void 0);
}
/**
* Read one archived team (already moved under `archive/`), or undefined when
* it was never archived.
* @param stateRoot - resolved absolute state root directory.
* @param teamId - the team id.
*/
async function readArchivedTeam(stateRoot, teamId) {
	return readTeam(join(stateRoot, "archive"), teamId);
}
/**
* List every archived team id under the state root.
* @param stateRoot - resolved absolute state root directory.
* @returns the archived team ids, empty when the archive does not exist.
*/
async function listArchivedTeamIds(stateRoot) {
	try {
		return (await readdir(join(stateRoot, "archive"), { withFileTypes: true })).filter((entry) => entry.isDirectory() && !entry.name.startsWith(".")).map((entry) => entry.name);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
		throw error;
	}
}
/**
* The visual state of one task: `claimed` after assignment, `running` only
* after the explicit in_progress update, `completed`
* when done, `failed`/`cancelled` when terminal without success, `blocked`
* while any dependency is unfinished, else `open`.
*/
function taskVisualState(status, dependencies, tasks) {
	if (status === "completed") return "completed";
	if (status === "failed") return "failed";
	if (status === "cancelled") return "cancelled";
	if (status === "in_progress") return "running";
	if (status === "claimed") return "claimed";
	const byId = new Map(tasks.map((task) => [task.id, task]));
	return dependencies.some((dependencyId) => {
		const dependency = byId.get(dependencyId);
		return dependency !== void 0 && dependency.status !== "completed";
	}) ? "blocked" : "open";
}
/**
* Longest dependency path depth per task id (each depth = one lane column).
*/
function taskDepthsById(tasks) {
	const byId = new Map(tasks.map((task) => [task.id, task]));
	const depths = /* @__PURE__ */ new Map();
	const visiting = /* @__PURE__ */ new Set();
	const depthOf = (taskId) => {
		const cached = depths.get(taskId);
		if (cached !== void 0) return cached;
		if (visiting.has(taskId)) return 0;
		const task = byId.get(taskId);
		if (task === void 0) return 0;
		visiting.add(taskId);
		const dependencies = task.dependencies.filter((dependencyId) => byId.has(dependencyId)).sort();
		const depth = dependencies.length === 0 ? 0 : 1 + Math.max(...dependencies.map(depthOf));
		visiting.delete(taskId);
		depths.set(taskId, depth);
		return depth;
	};
	for (const task of tasks) depthOf(task.id);
	return depths;
}
//#endregion
//#region src/integrations/metasteer-teams/official-bridge.ts
/**
* 官方 Agent Teams 协同桥。
*
* 设计目标：
* 1. 以 MetasteerTeams 为高级编排层（计划审批、质量门禁、成员调度、归档审计），
*    同时把任务 DAG 镜像到 DSH 官方 `agentTeams` 共享任务板，启用官方 Team 模式，
*    使官方 UI、官方 `team_task_*` 工具与外部客户端看到同一份进度。
* 2. 双向协调：本地任务变更自动同步到官方任务板；官方任务板中新建的任务会被
*    导入为本地未分配任务，官方完成的既有任务也会回写完成状态。
* 3. 完全可选：旧版 DSH 没有 `agentTeams` 服务时静默降级，仅使用原有任务板，
*    不增加任何必需依赖，也不修改官方包。
*
* 协同策略参考 Anthropic 多智能体研究系统（orchestrator-worker + 共享任务板）、
* MetaGPT（结构化交付契约）、AutoGen/OpenHands（可恢复共享状态）的通用做法，
* 同时保留 DSH 官方 Agent Teams 的权限与 CAS revision 语义。
*/
const BRIDGE_RECORD_VERSION = 1;
const BRIDGE_FILE = "official-bridge.json";
const SYNC_DEBOUNCE_MS = 120;
const MAX_OFFICIAL_SUBJECT = 200;
const MAX_OFFICIAL_DESCRIPTION = 16e3;
function emptyBridgeRecord() {
	return {
		version: BRIDGE_RECORD_VERSION,
		baselineOfficialIds: [],
		tasks: {}
	};
}
function clipText(value, max) {
	const clean = value.trim();
	if (clean.length <= max) return clean;
	return clean.slice(0, max - 1).trimEnd() + "…";
}
function normalizeTaskStatus(status) {
	if (status === "completed") return "completed";
	if (status === "claimed" || status === "in_progress") return "in_progress";
	return "pending";
}
/** 生成官方任务板中的描述文本，附带本地任务 id / 类型 / 状态标记。 */
function officialTaskDescription(task) {
	const base = task.description?.trim() || task.subject.trim();
	const marker = `\n\n[MetasteerTeams ${task.id} · ${task.kind ?? "work"}]`;
	return clipText(base, Math.max(1, MAX_OFFICIAL_DESCRIPTION - marker.length)) + marker;
}
function officialTaskSubject(task) {
	return clipText(task.subject, MAX_OFFICIAL_SUBJECT);
}
/** 用于判断本地任务自上次同步后是否发生过变化。 */
function taskSyncHash(task) {
	const payload = JSON.stringify({
		subject: task.subject,
		description: task.description ?? "",
		status: task.status,
		assignee: task.assignee ?? "",
		dependencies: [...task.dependencies].sort(),
		kind: task.kind ?? "work",
		round: task.round ?? 0
	});
	return createHash("sha1").update(payload).digest("hex");
}
/** 解析本地 assignee 对应的官方 session id；未生成会话的成员返回 undefined。 */
function resolveOfficialOwnerId(team, assignee) {
	if (assignee === void 0 || assignee === "") return void 0;
	if (assignee === "captain") return team.captainSessionId;
	const member = team.members.find((item) => item.name === assignee && item.status !== "removed");
	if (member === void 0 || member.id === "") return void 0;
	return member.id;
}
/** 把官方任务板的 owner session id 反解为本地成员名或 captain。 */
function resolveLocalAssignee(team, ownerId) {
	if (ownerId === void 0 || ownerId === "") return void 0;
	if (ownerId === team.captainSessionId) return "captain";
	return team.members.find((member) => member.id === ownerId)?.name;
}
function desiredOfficialState(team, task) {
	const status = normalizeTaskStatus(task.status);
	if (status === "pending") return { status: "pending" };
	const ownerId = resolveOfficialOwnerId(team, task.assignee);
	if (status === "in_progress") {
		if (ownerId === void 0) return { status: "pending" };
		return {
			status: "in_progress",
			ownerId
		};
	}
	return {
		status: "completed",
		...ownerId !== void 0 ? { ownerId } : { ownerId: team.captainSessionId }
	};
}
/**
* 纯函数：计算把一条本地任务的状态/归属同步到官方任务视图所需的最小 mutation 序列。
* 返回值里的 expectedRevision 已按顺序递增，调用方只需逐个执行。
*/
function planOfficialTaskMutations(team, task, official, mappedBlockedBy) {
	const mutations = [];
	let revision = official.revision;
	const taskId = official.id;
	const subject = officialTaskSubject(task);
	const description = officialTaskDescription(task);
	const needsEdit = official.subject !== subject || official.description !== description;
	const currentBlocked = [...official.blockedBy ?? []];
	const needsDependencies = currentBlocked.length !== mappedBlockedBy.length || currentBlocked.some((id, index) => id !== mappedBlockedBy[index]);
	if (needsEdit) mutations.push({
		action: "edit",
		taskId,
		expectedRevision: revision++,
		subject,
		description
	});
	if (needsDependencies) mutations.push({
		action: "set_dependencies",
		taskId,
		expectedRevision: revision++,
		blockedBy: [...mappedBlockedBy]
	});
	const desired = desiredOfficialState(team, task);
	let status = official.status;
	let ownerId = official.ownerId;
	const toPending = () => {
		if (status === "completed") {
			mutations.push({
				action: "reopen",
				taskId,
				expectedRevision: revision++
			});
			status = "pending";
			ownerId = void 0;
		}
		if (status === "in_progress") {
			mutations.push({
				action: "reassign",
				taskId,
				expectedRevision: revision++
			});
			status = "pending";
			ownerId = void 0;
		}
	};
	const toInProgress = (targetOwner) => {
		if (status === "completed") {
			mutations.push({
				action: "reopen",
				taskId,
				expectedRevision: revision++
			});
			status = "pending";
			ownerId = void 0;
		}
		if (status === "pending" || ownerId !== targetOwner) {
			mutations.push({
				action: "reassign",
				taskId,
				expectedRevision: revision++,
				owner: targetOwner
			});
			status = "in_progress";
			ownerId = targetOwner;
		}
	};
	if (desired.status === "pending") toPending();
	else if (desired.status === "in_progress") toInProgress(desired.ownerId ?? team.captainSessionId);
	else {
		toInProgress(desired.ownerId ?? team.captainSessionId);
		if (status !== "completed") {
			mutations.push({
				action: "complete",
				taskId,
				expectedRevision: revision++
			});
			status = "completed";
		}
	}
	return mutations;
}
/** 依赖感知的稳定拓扑排序；若出现异常环则保留原始顺序。 */
function sortTasksByDependencies(tasks) {
	const byId = new Map(tasks.map((task) => [task.id, task]));
	const visited = /* @__PURE__ */ new Set();
	const visiting = /* @__PURE__ */ new Set();
	const order = [];
	let cycle = false;
	const visit = (task) => {
		if (visited.has(task.id)) return;
		if (visiting.has(task.id)) {
			cycle = true;
			return;
		}
		visiting.add(task.id);
		for (const dep of task.dependencies) {
			const target = byId.get(dep);
			if (target !== void 0) visit(target);
		}
		visiting.delete(task.id);
		if (!visited.has(task.id)) {
			visited.add(task.id);
			order.push(task);
		}
	};
	for (const task of tasks) visit(task);
	return cycle ? [...tasks] : order;
}
async function readOfficialBridge(stateRoot, teamId) {
	try {
		const raw = await readFile(join(stateRoot, teamId, BRIDGE_FILE), "utf8");
		const parsed = JSON.parse(raw);
		if (parsed === null || typeof parsed !== "object") return void 0;
		const record = parsed;
		if (record.version !== BRIDGE_RECORD_VERSION) return void 0;
		const tasks = {};
		for (const [localId, link] of Object.entries(record.tasks ?? {})) {
			if (link === null || typeof link !== "object") continue;
			if (typeof link.officialId !== "string" || typeof link.revision !== "number" || typeof link.hash !== "string") continue;
			tasks[localId] = {
				officialId: link.officialId,
				revision: link.revision,
				hash: link.hash,
				origin: link.origin === "official" ? "official" : "metasteer"
			};
		}
		return {
			version: BRIDGE_RECORD_VERSION,
			...typeof record.enabledAt === "number" ? { enabledAt: record.enabledAt } : {},
			...typeof record.lastSyncAt === "number" ? { lastSyncAt: record.lastSyncAt } : {},
			baselineOfficialIds: Array.isArray(record.baselineOfficialIds) ? record.baselineOfficialIds.filter((id) => typeof id === "string") : [],
			tasks,
			...Array.isArray(record.pendingTaskIds) ? { pendingTaskIds: record.pendingTaskIds.filter((id) => typeof id === "string") } : {},
			...typeof record.conflicts === "number" && Number.isFinite(record.conflicts) ? { conflicts: Math.max(0, Math.floor(record.conflicts)) } : {},
			...typeof record.lastError === "string" && record.lastError !== "" ? { lastError: record.lastError.slice(0, 320) } : {},
			...typeof record.lastErrorAt === "number" && Number.isFinite(record.lastErrorAt) ? { lastErrorAt: record.lastErrorAt } : {},
			...typeof record.syncCount === "number" && Number.isFinite(record.syncCount) ? { syncCount: Math.max(0, Math.floor(record.syncCount)) } : {}
		};
	} catch (error) {
		if (error.code === "ENOENT") return void 0;
		return;
	}
}
async function writeOfficialBridge(stateRoot, teamId, record) {
	const dir = join(stateRoot, teamId);
	await mkdir(dir, { recursive: true });
	const target = join(dir, BRIDGE_FILE);
	const temp = join(dir, `.${BRIDGE_FILE}.${randomUUID()}.tmp`);
	await writeFile(temp, JSON.stringify(record, null, 2), "utf8");
	await rename(temp, target);
}
function officialServiceOf(ctx) {
	const candidate = ctx.get?.("agentTeams");
	if (candidate === null || typeof candidate !== "object") return void 0;
	const service = candidate;
	if (typeof service.isEnabled !== "function" || typeof service.setEnabled !== "function" || typeof service.listTasks !== "function" || typeof service.createTask !== "function" || typeof service.updateTask !== "function") return void 0;
	return candidate;
}
function agentOf(ctx, sessionId) {
	const agent = (ctx.get?.("agents"))?.get?.(sessionId);
	if (agent !== void 0) return agent;
	return ctx.agents?.get?.(sessionId);
}
/**
* 官方任务板镜像协调器。每个团队串行同步，写入防抖避免每次小修改触发抖动。
*/
var OfficialTeamBridge = class {
	ctx;
	stateDir;
	timers = /* @__PURE__ */ new Map();
	running = /* @__PURE__ */ new Set();
	queued = /* @__PURE__ */ new Map();
	disposed = false;
	constructor(ctx, stateDir) {
		this.ctx = ctx;
		this.stateDir = stateDir;
	}
	install() {
		const offWritten = onTeamWritten((stateRoot, teamId) => {
			this.schedule(stateRoot, teamId);
		});
		const offEvent = this.ctx.on?.("session/event", (session, event) => {
			const type = event?.type;
			if (type !== "team/task" && type !== "team/mode") return;
			const sid = session?.id;
			if (typeof sid !== "string" || sid === "") return;
			const cwd = session?.header?.cwd;
			const workspace = typeof cwd === "string" && cwd !== "" ? cwd : process.cwd();
			this.scheduleByCaptain(join(workspace, this.stateDir), sid);
		});
		return () => {
			this.dispose();
			offWritten();
			if (typeof offEvent === "function") offEvent();
		};
	}
	dispose() {
		this.disposed = true;
		for (const timer of this.timers.values()) clearTimeout(timer);
		this.timers.clear();
		this.queued.clear();
	}
	keyOf(stateRoot, teamId) {
		return `${stateRoot}\u0000${teamId}`;
	}
	teamLockKey(stateRoot, teamId) {
		return `team:${stateRoot}:${teamId}`;
	}
	schedule(stateRoot, teamId) {
		if (this.disposed) return;
		const key = this.keyOf(stateRoot, teamId);
		if (this.running.has(key)) {
			this.queued.set(key, true);
			return;
		}
		const existing = this.timers.get(key);
		if (existing !== void 0) clearTimeout(existing);
		const timer = setTimeout(() => {
			this.timers.delete(key);
			this.flush(stateRoot, teamId);
		}, SYNC_DEBOUNCE_MS);
		this.timers.set(key, timer);
	}
	async scheduleByCaptain(stateRoot, captainSessionId) {
		try {
			const team = await findTeamByCaptain(stateRoot, captainSessionId);
			if (team !== void 0) this.schedule(stateRoot, team.id);
		} catch {}
	}
	async flush(stateRoot, teamId) {
		if (this.disposed) return;
		const key = this.keyOf(stateRoot, teamId);
		if (this.running.has(key)) {
			this.queued.set(key, true);
			return;
		}
		this.running.add(key);
		try {
			await withTeamLock(this.teamLockKey(stateRoot, teamId), async () => {
				if (this.disposed) return;
				const team = await readTeam(stateRoot, teamId);
				if (team === void 0 || team.phase === "staged") return;
				const service = officialServiceOf(this.ctx);
				if (service === void 0) return;
				const captain = agentOf(this.ctx, team.captainSessionId);
				if (captain === void 0) return;
				try {
					if (!service.isEnabled(captain)) await service.setEnabled(captain, true);
				} catch (error) {
					this.logDebug(`official team mode unavailable for ${teamId}: ${String(error)}`);
					return;
				}
				let officialTasks = service.listTasks(captain).filter((task) => task.status !== "deleted");
				let record = await readOfficialBridge(stateRoot, teamId);
				if (record === void 0) record = {
					...emptyBridgeRecord(),
					enabledAt: Date.now(),
					baselineOfficialIds: officialTasks.map((task) => task.id)
				};
				else {
					const reconciled = await this.reconcileInbound(team, officialTasks, record);
					if (reconciled.changed) await writeTeam(stateRoot, team);
					record = reconciled.record;
				}
				officialTasks = service.listTasks(captain).filter((task) => task.status !== "deleted");
				const synced = await this.syncOutbound(captain, service, team, officialTasks, record);
				synced.lastSyncAt = Date.now();
				synced.syncCount = (synced.syncCount ?? 0) + 1;
				if ((synced.pendingTaskIds ?? []).length === 0) {
					delete synced.lastError;
					delete synced.lastErrorAt;
				}
				await writeOfficialBridge(stateRoot, teamId, synced);
			});
		} catch (error) {
			this.logDebug(`official bridge sync failed for ${teamId}: ${String(error)}`);
		} finally {
			this.running.delete(key);
			if (this.queued.get(key) === true && !this.disposed) {
				this.queued.delete(key);
				this.schedule(stateRoot, teamId);
			} else this.queued.delete(key);
		}
	}
	async applyMutations(agent, service, mutations) {
		let latest;
		for (const mutation of mutations) {
			const request = {
				taskId: mutation.taskId,
				expectedRevision: mutation.expectedRevision,
				action: mutation.action,
				...mutation.action === "edit" ? {
					...mutation.subject !== void 0 ? { subject: mutation.subject } : {},
					...mutation.description !== void 0 ? { description: mutation.description } : {}
				} : {},
				...mutation.action === "set_dependencies" ? { blockedBy: mutation.blockedBy } : {},
				...mutation.action === "reassign" && mutation.owner !== void 0 ? { owner: mutation.owner } : {}
			};
			latest = await service.updateTask(agent, request);
		}
		return latest;
	}
	async syncOutbound(captain, service, team, officialTasks, record) {
		const officialById = new Map(officialTasks.map((task) => [task.id, task]));
		const ordered = sortTasksByDependencies(team.tasks);
		const pendingTaskIds = [];
		for (const task of ordered) try {
			const mappedBlockedBy = task.dependencies.map((dep) => record.tasks[dep]?.officialId).filter((id) => id !== void 0 && officialById.has(id));
			let link = record.tasks[task.id];
			if (link !== void 0 && !officialById.has(link.officialId)) {
				delete record.tasks[task.id];
				link = void 0;
			}
			if (link === void 0) {
				const marker = `[MetasteerTeams ${task.id} · `;
				const usedOfficialIds = new Set(Object.values(record.tasks).map((item) => item.officialId));
				const adoptable = officialTasks.find((official) => !usedOfficialIds.has(official.id) && official.description.includes(marker));
				if (adoptable !== void 0) {
					link = {
						officialId: adoptable.id,
						revision: adoptable.revision,
						hash: "",
						origin: "metasteer"
					};
					record.tasks[task.id] = link;
					officialById.set(adoptable.id, adoptable);
					this.logDebug(`official bridge adopted existing mirror ${adoptable.id} for task ${task.id}`);
				} else {
					const created = await service.createTask(captain, {
						subject: officialTaskSubject(task),
						description: officialTaskDescription(task),
						blockedBy: mappedBlockedBy,
						writeScopes: []
					});
					officialById.set(created.id, created);
					link = {
						officialId: created.id,
						revision: created.revision,
						hash: taskSyncHash(task),
						origin: "metasteer"
					};
					record.tasks[task.id] = link;
					const followUps = planOfficialTaskMutations(team, task, created, mappedBlockedBy);
					if (followUps.length > 0) {
						const latest = await this.applyMutations(captain, service, followUps);
						if (latest !== void 0) {
							officialById.set(latest.id, latest);
							link.revision = latest.revision;
						}
					}
					link.hash = taskSyncHash(task);
					continue;
				}
			}
			const current = officialById.get(link.officialId);
			if (current === void 0) continue;
			const localHash = taskSyncHash(task);
			if (localHash === link.hash && current.revision > link.revision) {
				link.revision = current.revision;
				continue;
			}
			const mutations = planOfficialTaskMutations(team, task, current, mappedBlockedBy);
			if (mutations.length > 0) {
				const latest = await this.applyMutations(captain, service, mutations);
				if (latest !== void 0) {
					officialById.set(latest.id, latest);
					link.revision = latest.revision;
				}
			} else link.revision = current.revision;
			link.hash = localHash;
		} catch (error) {
			pendingTaskIds.push(task.id);
			const message = String(error);
			if (/revision|conflict|TEAM_TASK_REVISION|already|CAS/iu.test(message)) record.conflicts = (record.conflicts ?? 0) + 1;
			record.lastError = clipText(message, 320);
			record.lastErrorAt = Date.now();
			this.logDebug(`official bridge skipped task ${task.id}: ${message}`);
		}
		record.pendingTaskIds = pendingTaskIds;
		for (const localId of Object.keys(record.tasks)) if (!team.tasks.some((task) => task.id === localId)) delete record.tasks[localId];
		return record;
	}
	async reconcileInbound(team, officialTasks, record) {
		const linkByOfficialId = /* @__PURE__ */ new Map();
		for (const [localId, link] of Object.entries(record.tasks)) linkByOfficialId.set(link.officialId, {
			localId,
			link
		});
		const baseline = new Set(record.baselineOfficialIds);
		let changed = false;
		let nextTaskSeq = team.taskSeq;
		for (const official of officialTasks) {
			const mapped = linkByOfficialId.get(official.id);
			if (mapped === void 0) {
				if (baseline.has(official.id)) continue;
				const localId = `t${nextTaskSeq + 1}`;
				nextTaskSeq += 1;
				const deps = (official.blockedBy ?? []).map((id) => linkByOfficialId.get(id)?.localId).filter((id) => id !== void 0);
				const assignee = resolveLocalAssignee(team, official.ownerId);
				const description = official.description.replace(/\n\n\[MetasteerTeams [^\]]+\]$/u, "").trim();
				const imported = {
					id: localId,
					subject: official.subject,
					...description !== "" ? { description } : {},
					status: official.status === "completed" ? "completed" : official.status === "in_progress" && assignee !== void 0 ? "claimed" : "pending",
					...assignee !== void 0 ? { assignee } : {},
					dependencies: deps,
					kind: "work",
					createdAt: Date.now(),
					updatedAt: Date.now()
				};
				team.tasks.push(imported);
				team.taskSeq = nextTaskSeq;
				const link = {
					officialId: official.id,
					revision: official.revision,
					hash: taskSyncHash(imported),
					origin: "official"
				};
				record.tasks[localId] = link;
				linkByOfficialId.set(official.id, {
					localId,
					link
				});
				changed = true;
				continue;
			}
			const localTask = team.tasks.find((task) => task.id === mapped.localId);
			if (localTask === void 0) {
				delete record.tasks[mapped.localId];
				changed = true;
				continue;
			}
			const localHash = taskSyncHash(localTask);
			if (official.revision <= mapped.link.revision || localHash !== mapped.link.hash) continue;
			let localChanged = false;
			if (official.status === "completed" && localTask.status !== "completed") {
				localTask.status = "completed";
				delete localTask.attemptId;
				localTask.updatedAt = Date.now();
				const note = "\n\n[已通过官方 Agent Teams 任务板完成]";
				if (!(localTask.output ?? "").includes(note.trim())) localTask.output = `${(localTask.output ?? "").trim()}${note}`.trim();
				localChanged = true;
			} else if (official.status === "pending" && (localTask.status === "claimed" || localTask.status === "in_progress")) {
				localTask.status = "pending";
				delete localTask.attemptId;
				delete localTask.assignee;
				localTask.updatedAt = Date.now();
				localChanged = true;
			} else if (official.status === "in_progress") {
				const assignee = resolveLocalAssignee(team, official.ownerId);
				if (assignee !== void 0 && (localTask.status === "pending" || localTask.assignee !== assignee)) {
					localTask.status = localTask.status === "pending" ? "claimed" : localTask.status;
					localTask.assignee = assignee;
					localTask.updatedAt = Date.now();
					localChanged = true;
				}
			}
			mapped.link.revision = official.revision;
			if (localChanged) mapped.link.hash = taskSyncHash(localTask);
			changed = changed || localChanged;
		}
		return {
			record,
			changed
		};
	}
	logDebug(message) {
		const logger = this.ctx.logger;
		try {
			logger?.debug?.(`metasteer-teams: ${message}`);
		} catch {}
	}
};
/** 安装官方协同桥；旧版 Harness 无 agentTeams 时自动空转降级。 */
function installOfficialTeamBridge(ctx, stateDir) {
	return new OfficialTeamBridge(ctx, stateDir).install();
}
//#endregion
//#region src/integrations/metasteer-teams/orchestration.ts
const PENDING_STALL_MS = 6e5;
const ACTIVE_STALL_MS = 27e5;
const READY_TTL_MS = 6e5;
const STOP_WORDS = /* @__PURE__ */ new Set([
	"the",
	"and",
	"for",
	"that",
	"with",
	"this",
	"from",
	"into",
	"your",
	"about",
	"task",
	"work",
	"use",
	"using",
	"make",
	"when",
	"then",
	"than",
	"all",
	"any",
	"not",
	"are",
	"was",
	"were",
	"have",
	"has",
	"had",
	"will",
	"can",
	"should",
	"must",
	"please",
	"team",
	"member",
	"的",
	"了",
	"和",
	"与",
	"及",
	"在",
	"是",
	"为",
	"把",
	"将",
	"对",
	"并",
	"一个",
	"进行",
	"需要"
]);
const CRITICAL_RE = /\b(critical|urgent|blocker|blocking|p0|prod(?:uction)? outage|security incident)\b|紧急|阻塞|最高优先|立即处理|线上故障/iu;
const HIGH_RE = /\b(review|verify|verification|acceptance|gate|fix|repair|security|audit)\b|验收|评审|审核|修复|验证|安全|审计/iu;
function clamp(value, min, max) {
	return Math.max(min, Math.min(max, value));
}
function round(value, digits = 2) {
	const factor = 10 ** digits;
	return Math.round(value * factor) / factor;
}
function clip(text, max) {
	const clean = text.replace(/\s+/gu, " ").trim();
	if (clean.length <= max) return clean;
	return clean.slice(0, Math.max(0, max - 1)).trimEnd() + "…";
}
function tokensOf(text) {
	return (text.toLowerCase().match(/[\p{L}\p{N}_./-]+/gu) ?? []).filter((token) => token.length >= 2 && !STOP_WORDS.has(token));
}
function isClosed(status) {
	return status === "completed" || status === "cancelled" || status === "failed";
}
function kindBasePriority(kind) {
	switch (kind) {
		case "requirements": return 86;
		case "repair": return 82;
		case "review": return 76;
		case "verification": return 72;
		case "integration": return 70;
		case "implementation": return 62;
		case "work": return 50;
		default: return 50;
	}
}
function findCycles(tasks) {
	const byId = new Map(tasks.map((task) => [task.id, task]));
	const state = /* @__PURE__ */ new Map();
	const stack = [];
	const cycles = [];
	const seen = /* @__PURE__ */ new Set();
	const visit = (id) => {
		const current = state.get(id);
		if (current === "done") return;
		if (current === "visiting") {
			const index = stack.indexOf(id);
			if (index >= 0) {
				const cycle = [...stack.slice(index), id];
				const key = [...new Set(cycle)].sort().join(",");
				if (!seen.has(key)) {
					seen.add(key);
					cycles.push(cycle);
				}
			}
			return;
		}
		const task = byId.get(id);
		if (task === void 0) return;
		state.set(id, "visiting");
		stack.push(id);
		for (const dep of task.dependencies) if (byId.has(dep)) visit(dep);
		stack.pop();
		state.set(id, "done");
	};
	for (const task of tasks) visit(task.id);
	return cycles;
}
/**
* 分析团队当前 DAG、负载、风险与协作状态。
* @param team 团队持久化状态。
* @param now 当前时间戳，测试可注入固定时间。
* @returns 只读编排快照，可直接挂到 metasteer_teams_status 返回并在 UI/日志中展示。
*/
function analyzeTeamOrchestration(team, now = Date.now()) {
	const tasks = team.tasks;
	const byId = new Map(tasks.map((task) => [task.id, task]));
	const members = team.members.filter((member) => member.status !== "removed");
	const cycles = findCycles(tasks);
	const dependents = /* @__PURE__ */ new Map();
	for (const task of tasks) for (const dep of task.dependencies) {
		const list = dependents.get(dep) ?? [];
		list.push(task.id);
		dependents.set(dep, list);
	}
	const downstreamCache = /* @__PURE__ */ new Map();
	const downstreamOf = (id) => {
		const cached = downstreamCache.get(id);
		if (cached !== void 0) return cached;
		const visited = /* @__PURE__ */ new Set();
		const queue = [...dependents.get(id) ?? []];
		while (queue.length > 0) {
			const current = queue.shift();
			if (current === void 0 || visited.has(current)) continue;
			visited.add(current);
			const task = byId.get(current);
			if (task !== void 0 && !isClosed(task.status)) queue.push(...dependents.get(current) ?? []);
		}
		downstreamCache.set(id, visited.size);
		return visited.size;
	};
	const taskInsights = tasks.filter((task) => task.status !== "cancelled").map((task) => {
		const kind = taskKindOf(task);
		const blockedBy = task.dependencies.filter((dep) => {
			const target = byId.get(dep);
			return target !== void 0 && target.status !== "completed";
		});
		const ready = task.status === "pending" && !task.reassigning && blockedBy.length === 0;
		const text = `${task.subject} ${task.description ?? ""} ${task.objective ?? ""}`;
		let priority = kindBasePriority(kind) + (task.status === "failed" ? 12 : 0);
		if (CRITICAL_RE.test(text)) priority = Math.max(priority, 94);
		else if (HIGH_RE.test(text)) priority += 8;
		const downstream = downstreamOf(task.id);
		priority += Math.min(16, downstream * 4);
		const ageMs = Math.max(0, now - (task.updatedAt || task.createdAt));
		if (task.status === "pending" && ageMs > READY_TTL_MS) priority += 4;
		priority = clamp(round(priority, 1), 0, 100);
		const priorityLabel = priority >= 86 ? "critical" : priority >= 68 ? "high" : priority >= 45 ? "normal" : "low";
		const stalled = task.reassigning === true ? false : task.status === "pending" ? blockedBy.length === 0 && ageMs > PENDING_STALL_MS : (task.status === "claimed" || task.status === "in_progress") && ageMs > ACTIVE_STALL_MS;
		return {
			id: task.id,
			subject: task.subject,
			status: task.status,
			kind,
			...task.assignee !== void 0 && task.assignee !== "" ? { assignee: task.assignee } : {},
			priority,
			priorityLabel,
			ready,
			blockedBy,
			downstream,
			weight: round(1 + priority / 50, 2),
			stalled
		};
	});
	const insightById = new Map(taskInsights.map((insight) => [insight.id, insight]));
	const readyTaskIds = taskInsights.filter((insight) => insight.ready).sort((a, b) => b.priority - a.priority || b.downstream - a.downstream || a.id.localeCompare(b.id)).map((insight) => insight.id);
	const blocked = taskInsights.filter((insight) => (insight.status === "pending" || insight.status === "claimed" || insight.status === "in_progress") && insight.blockedBy.length > 0).map((insight) => ({
		id: insight.id,
		subject: insight.subject,
		blockedBy: insight.blockedBy
	}));
	const failedTaskIds = taskInsights.filter((insight) => insight.status === "failed").map((insight) => insight.id);
	const stalledTaskIds = taskInsights.filter((insight) => insight.stalled).map((insight) => insight.id);
	const depthCache = /* @__PURE__ */ new Map();
	const resolving = /* @__PURE__ */ new Set();
	const criticalFrom = (id) => {
		const cached = depthCache.get(id);
		if (cached !== void 0) return cached;
		const task = byId.get(id);
		if (task === void 0 || isClosed(task.status) || resolving.has(id)) return {
			length: 0,
			weight: 0,
			path: []
		};
		resolving.add(id);
		let best = {
			length: 0,
			weight: 0,
			path: []
		};
		for (const dep of task.dependencies) {
			const candidate = criticalFrom(dep);
			if (candidate.length > best.length || candidate.length === best.length && candidate.weight > best.weight) best = candidate;
		}
		resolving.delete(id);
		const weight = insightById.get(id)?.weight ?? 1;
		const result = {
			length: best.length + 1,
			weight: round(best.weight + weight, 2),
			path: [...best.path, id]
		};
		depthCache.set(id, result);
		return result;
	};
	let criticalPath = {
		taskIds: [],
		length: 0,
		weight: 0
	};
	for (const task of tasks) {
		if (isClosed(task.status)) continue;
		const candidate = criticalFrom(task.id);
		if (candidate.length > criticalPath.length || candidate.length === criticalPath.length && candidate.weight > criticalPath.weight) criticalPath = {
			taskIds: candidate.path,
			length: candidate.length,
			weight: candidate.weight
		};
	}
	const workload = members.map((member) => {
		const assigned = taskInsights.filter((insight) => insight.assignee === member.name && !isClosed(insight.status));
		const activeTaskIds = assigned.filter((insight) => insight.status === "claimed" || insight.status === "in_progress").map((insight) => insight.id);
		const pendingTaskIds = assigned.filter((insight) => insight.status === "pending").map((insight) => insight.id);
		const loadScore = round(activeTaskIds.length * 1.4 + pendingTaskIds.length * .4 + (member.status === "working" ? .2 : 0), 2);
		return {
			name: member.name,
			role: member.role ?? "",
			status: member.status,
			activeTaskIds,
			pendingTaskIds,
			loadScore,
			overloaded: activeTaskIds.length > 1 || loadScore >= 2.4
		};
	});
	const recommendations = [];
	for (const taskId of readyTaskIds.slice(0, 8)) {
		const insight = insightById.get(taskId);
		const task = byId.get(taskId);
		if (insight === void 0 || task === void 0) continue;
		const taskTokens = new Set(tokensOf(`${task.subject} ${task.description ?? ""} ${task.objective ?? ""}`));
		const candidates = [];
		for (const member of members) {
			const load = workload.find((item) => item.name === member.name)?.loadScore ?? 0;
			const roleTokens = tokensOf(member.role ?? "");
			const idTokens = tokensOf(member.name);
			const skillHits = [.../* @__PURE__ */ new Set([...roleTokens, ...idTokens])].filter((token) => taskTokens.has(token));
			let score = 50 + skillHits.length * 14 - load * 16;
			if (member.status === "idle") score += 12;
			if (member.status === "working") score -= 8;
			if (insight.assignee === member.name) score += 10;
			if (task.kind === "review" && /review|qa|test|审核|评审|测试/iu.test(`${member.name} ${member.role ?? ""}`)) score += 12;
			if (task.kind === "implementation" && /engineer|developer|dev|coder|实现|开发/iu.test(`${member.name} ${member.role ?? ""}`)) score += 10;
			if (task.kind === "verification" && /qa|test|verify|测试|验证/iu.test(`${member.name} ${member.role ?? ""}`)) score += 12;
			const reason = skillHits.length > 0 ? `matches ${skillHits.slice(0, 3).join(", ")}; load ${load}` : `available capacity; load ${load}`;
			candidates.push({
				assignee: member.name,
				score: round(score, 1),
				reason
			});
		}
		const captainScore = 40 + (task.kind === "integration" || task.kind === "review" ? 12 : 0) - (insight.assignee === "captain" ? 8 : 0);
		candidates.push({
			assignee: "captain",
			score: round(captainScore, 1),
			reason: "captain fallback"
		});
		candidates.sort((a, b) => b.score - a.score || a.assignee.localeCompare(b.assignee));
		const best = candidates[0];
		if (best !== void 0) recommendations.push({
			taskId,
			subject: task.subject,
			assignee: best.assignee,
			reason: best.reason,
			score: best.score,
			alternatives: candidates.slice(1, 4).map((item) => ({
				assignee: item.assignee,
				score: item.score
			}))
		});
	}
	const pendingIds = new Set(taskInsights.filter((insight) => !isClosed(insight.status) && insight.status !== "failed").map((insight) => insight.id));
	const levelCache = /* @__PURE__ */ new Map();
	const levelOf = (id, visiting = /* @__PURE__ */ new Set()) => {
		const cached = levelCache.get(id);
		if (cached !== void 0) return cached;
		if (visiting.has(id)) return 0;
		const task = byId.get(id);
		if (task === void 0 || !pendingIds.has(id)) return 0;
		visiting.add(id);
		let level = 0;
		for (const dep of task.dependencies) {
			const target = byId.get(dep);
			if (target === void 0) continue;
			if (target.status === "completed" || target.status === "cancelled") continue;
			level = Math.max(level, levelOf(dep, visiting) + 1);
		}
		visiting.delete(id);
		levelCache.set(id, level);
		return level;
	};
	const waveMap = /* @__PURE__ */ new Map();
	for (const task of tasks) {
		if (!pendingIds.has(task.id)) continue;
		const level = levelOf(task.id);
		const list = waveMap.get(level) ?? [];
		list.push(task.id);
		waveMap.set(level, list);
	}
	const waves = [...waveMap.entries()].sort((a, b) => a[0] - b[0]).map(([, ids]) => ids.sort((a, b) => (insightById.get(b)?.priority ?? 0) - (insightById.get(a)?.priority ?? 0) || a.localeCompare(b)));
	const maxParallelism = waves.reduce((max, wave) => Math.max(max, wave.length), 0);
	const unassignedReady = readyTaskIds.filter((id) => {
		return insightById.get(id)?.assignee === void 0;
	});
	const overloadedMembers = workload.filter((item) => item.overloaded);
	const activeCount = taskInsights.filter((insight) => insight.status === "claimed" || insight.status === "in_progress").length;
	const completedCount = taskInsights.filter((insight) => insight.status === "completed").length;
	const signals = [];
	let healthScore = 100;
	if (cycles.length > 0) {
		healthScore -= Math.min(45, cycles.length * 25);
		signals.push(`dependency cycle detected: ${cycles[0].join(" -> ")}`);
	}
	if (failedTaskIds.length > 0) {
		healthScore -= Math.min(24, failedTaskIds.length * 8);
		signals.push(`${failedTaskIds.length} failed task(s) need retry or reassignment: ${failedTaskIds.slice(0, 4).join(", ")}`);
	}
	if (stalledTaskIds.length > 0) {
		healthScore -= Math.min(24, stalledTaskIds.length * 8);
		signals.push(`${stalledTaskIds.length} stalled task(s) without progress: ${stalledTaskIds.slice(0, 4).join(", ")}`);
	}
	if (unassignedReady.length > 0) {
		healthScore -= Math.min(16, unassignedReady.length * 4);
		signals.push(`${unassignedReady.length} ready task(s) unassigned: ${unassignedReady.slice(0, 4).join(", ")}`);
	}
	if (overloadedMembers.length > 0) {
		healthScore -= Math.min(16, overloadedMembers.length * 8);
		signals.push(`overloaded member(s): ${overloadedMembers.map((item) => `${item.name} (${item.loadScore})`).join(", ")}`);
	}
	const unfinished = taskInsights.filter((insight) => !isClosed(insight.status)).length;
	if (unfinished > 0 && members.length === 0) {
		healthScore -= 15;
		signals.push("unfinished tasks exist but no active team members");
	}
	if (cycles.length === 0 && stalledTaskIds.length === 0 && failedTaskIds.length === 0 && unassignedReady.length === 0) signals.push(unfinished === 0 ? "all tasks closed" : "board is balanced and ready for parallel dispatch");
	healthScore = clamp(Math.round(healthScore), 0, 100);
	const grade = healthScore >= 85 ? "excellent" : healthScore >= 70 ? "good" : healthScore >= 50 ? "fair" : "poor";
	const suggestions = [];
	if (cycles.length > 0) suggestions.push(`Break dependency cycle first: ${cycles[0].join(" -> ")}`);
	if (readyTaskIds.length > 1) suggestions.push(`Dispatch ready tasks in parallel: ${readyTaskIds.slice(0, 6).join(", ")}`);
	else if (readyTaskIds.length === 1) suggestions.push(`Dispatch next ready task: ${readyTaskIds[0]}`);
	if (recommendations.length > 0) {
		const top = recommendations[0];
		if (top.alternatives.every((item) => item.score < top.score)) suggestions.push(`Suggested assignment: ${top.taskId} -> ${top.assignee} (${top.reason})`);
	}
	if (criticalPath.taskIds.length > 0) suggestions.push(`Protect critical path: ${criticalPath.taskIds.join(" -> ")}`);
	for (const member of overloadedMembers) suggestions.push(`Rebalance ${member.name}: ${member.activeTaskIds.length} active tasks`);
	if (stalledTaskIds.length > 0) suggestions.push(`Check stalled tasks: ${stalledTaskIds.slice(0, 4).join(", ")}`);
	if (failedTaskIds.length > 0) suggestions.push(`Retry or reassign failed tasks: ${failedTaskIds.slice(0, 4).join(", ")}`);
	const completed = taskInsights.filter((insight) => insight.status === "completed").map((insight) => byId.get(insight.id)).filter((task) => task !== void 0).sort((a, b) => b.updatedAt - a.updatedAt);
	const decisions = completed.slice(0, 5).map((task) => {
		const output = (task.output ?? "").trim();
		return `${task.id}: ${clip(output !== "" ? output : task.subject, 160)}`;
	});
	const constraints = [];
	if (team.profile?.protocol !== void 0 && team.profile.protocol.trim() !== "") constraints.push(clip(team.profile.protocol, 160));
	for (const task of tasks.filter((item) => !isClosed(item.status) && item.kind !== void 0 && item.kind !== "work" && item.kind !== "implementation")) {
		for (const item of task.outOfScope ?? []) if (constraints.length < 5) constraints.push(clip(`${task.id} out-of-scope: ${item}`, 140));
		for (const item of task.acceptance ?? []) if (constraints.length < 5) constraints.push(clip(`${task.id} acceptance: ${item}`, 140));
	}
	const openTasks = taskInsights.filter((insight) => !isClosed(insight.status)).sort((a, b) => Number(b.ready) - Number(a.ready) || b.priority - a.priority || a.id.localeCompare(b.id)).slice(0, 8).map((insight) => `${insight.id} [${insight.status}]${insight.assignee ? ` -> ${insight.assignee}` : ""} ${clip(insight.subject, 100)}`);
	const blockers = blocked.slice(0, 6).map((item) => `${item.id} waits on ${item.blockedBy.join(",")}: ${clip(item.subject, 90)}`);
	const lessons = taskInsights.filter((insight) => insight.status === "failed").map((insight) => byId.get(insight.id)).filter((task) => task !== void 0).slice(0, 4).map((task) => `${task.id}: ${clip(task.output !== void 0 && task.output.trim() !== "" ? task.output : task.subject, 160)}`);
	const artifactSet = /* @__PURE__ */ new Set();
	for (const task of completed) for (const path of task.changedPaths ?? []) if (path !== "" && artifactSet.size < 10) artifactSet.add(path);
	const artifacts = [...artifactSet];
	const summary = clip([
		`Goal: ${clip(team.description ?? team.profile?.description ?? team.name, 160)}`,
		`Open: ${openTasks.length}`,
		`Ready: ${readyTaskIds.length}`,
		`Blocked: ${blocked.length}`,
		`Critical: ${criticalPath.taskIds.join(">") || "none"}`,
		`Health: ${healthScore}/100`
	].join(" | "), 420);
	return {
		generatedAt: now,
		health: {
			score: healthScore,
			grade,
			signals: signals.slice(0, 8)
		},
		counts: {
			tasks: taskInsights.length,
			active: activeCount,
			completed: completedCount,
			failed: failedTaskIds.length,
			ready: readyTaskIds.length,
			blocked: blocked.length,
			stalled: stalledTaskIds.length,
			unassignedReady: unassignedReady.length
		},
		readyTaskIds,
		blocked: blocked.slice(0, 12),
		cycles,
		criticalPath: {
			taskIds: criticalPath.taskIds,
			length: criticalPath.length,
			weight: criticalPath.weight
		},
		failedTaskIds,
		stalledTaskIds,
		tasks: taskInsights,
		workload,
		recommendations,
		blackboard: {
			goal: clip(team.description ?? team.profile?.description ?? team.name, 300),
			decisions,
			constraints: constraints.slice(0, 6),
			openTasks,
			blockers,
			lessons,
			artifacts,
			summary
		},
		coordination: {
			waves,
			maxParallelism,
			suggestions: suggestions.slice(0, 8)
		}
	};
}
/** 把编排快照渲染为 metasteer_teams_status 的可读文本段落。 */
function renderOrchestration(orchestration) {
	const lines = [];
	const { health, counts, coordination, blackboard } = orchestration;
	lines.push(`Orchestration: health ${health.score}/100 (${health.grade}) · ready ${counts.ready} · active ${counts.active} · blocked ${counts.blocked} · stalled ${counts.stalled}`);
	if (orchestration.criticalPath.taskIds.length > 0) lines.push(`Critical path: ${orchestration.criticalPath.taskIds.join(" -> ")} (weight ${orchestration.criticalPath.weight})`);
	if (orchestration.readyTaskIds.length > 0) lines.push(`Ready now: ${orchestration.readyTaskIds.join(", ")}`);
	if (orchestration.blocked.length > 0) lines.push(`Blocked: ${orchestration.blocked.slice(0, 6).map((item) => `${item.id}←${item.blockedBy.join(",")}`).join(" · ")}`);
	if (orchestration.workload.length > 0) lines.push(`Workload: ${orchestration.workload.map((item) => `${item.name} ${item.activeTaskIds.length} active/${item.pendingTaskIds.length} pending (load ${item.loadScore}${item.overloaded ? ", overloaded" : ""})`).join(" · ")}`);
	if (orchestration.recommendations.length > 0) {
		lines.push("Suggested assignments:");
		for (const item of orchestration.recommendations.slice(0, 5)) lines.push(`  - ${item.taskId} → ${item.assignee} (${item.reason}; score ${item.score})`);
	}
	if (coordination.waves.length > 0) lines.push(`Parallel waves (max ${coordination.maxParallelism}): ${coordination.waves.slice(0, 4).map((wave, index) => `W${index + 1}[${wave.join(",")}]`).join(" → ")}`);
	if (coordination.suggestions.length > 0) {
		lines.push("Coordination suggestions:");
		for (const suggestion of coordination.suggestions.slice(0, 5)) lines.push(`  - ${suggestion}`);
	}
	if (health.signals.length > 0) lines.push(`Health signals: ${health.signals.join("; ")}`);
	lines.push(`Blackboard: ${blackboard.summary}`);
	return lines;
}
//#endregion
//#region src/integrations/metasteer-teams/artifacts.ts
/**
* Workspace byte identity: the only module in this plugin that reads artifact
* bytes off disk.
*
* Two plugin surfaces need it:
*  · a quality verdict must record which revision it judged (issue #161), so
*    delivery can refuse to advertise bytes no review ever saw;
*  · an auto-generated work order must record the workspace it was derived
*    from (issue #174), so it can be marked stale after a later round edits a
*    cited file.
*
* Safety rules this module must never lose:
*  · directory traversal never follows symlinks, and every explicitly named
*    path is resolved with `realpath` and rejected when it leaves the
*    workspace — a symlink must not become a read of arbitrary host files, and
*    a symlink cycle must not become an infinite walk;
*  · a scope that cannot be enumerated completely (file cap, unreadable
*    directory, non-workspace-relative path) produces an explicit
*    {@link ArtifactScopeGap} instead of a short list that reads as complete;
*  · "could not be read" is recorded separately from "does not exist";
*  · plugins and secrets never enter a broad scope by accident.
*
* The gate rules themselves stay pure: they receive {@link ArtifactDigest}
* values from here and never touch the filesystem.
* @module metasteer-teams/artifacts
*/
/**
* Directory segments never walked when a scope pattern names a directory:
* version control, the harness state root, plugin-private team state, and
* installed packages. They are either huge, plugin-private, or not project
* artifacts.
*/
const SKIPPED_SEGMENTS = /* @__PURE__ */ new Set([
	".git",
	".dsh",
	".metasteer-teams",
	"node_modules"
]);
function errorCode(error) {
	const code = error?.code;
	return typeof code === "string" ? code : "EIO";
}
function workspaceRootOf(workspace) {
	try {
		return realpathSync(workspace);
	} catch {
		return;
	}
}
/** Is `absolute` (already resolved) inside the workspace root? */
function insideRoot(root, absolute) {
	const rel = relative(root, absolute);
	return rel === "" || rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}
/** `true` inside, `false` escapes the workspace, `undefined` unresolvable. */
function resolvesInside(root, absolute) {
	try {
		return insideRoot(root, realpathSync(absolute));
	} catch {
		return;
	}
}
/**
* Chunk size for the streaming digest. The activity panel polls the audit
* about once a second, so hashing must never read a whole artifact into
* memory: a multi-gigabyte file would otherwise stall the host process.
*/
const HASH_CHUNK_BYTES = 65536;
/**
* sha256 one file in constant memory (one reusable chunk buffer), never
* loading the whole artifact. Throws the underlying filesystem error so the
* caller can distinguish "cannot read" from "absent".
*/
function hashFileConstantMemory(absolute) {
	const handle = openSync(absolute, "r");
	try {
		const hash = createHash("sha256");
		const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
		let size = 0;
		for (;;) {
			const read = readSync(handle, buffer, 0, buffer.byteLength, null);
			if (read <= 0) break;
			size += read;
			hash.update(read === buffer.byteLength ? buffer : buffer.subarray(0, read));
		}
		return {
			sha256: hash.digest("hex"),
			size
		};
	} finally {
		closeSync(handle);
	}
}
function inspectPath(workspaceRoot, workspace, normalized) {
	const absolute = join(workspace, normalized);
	let stats;
	try {
		stats = lstatSync(absolute);
	} catch (error) {
		const code = errorCode(error);
		return code === "ENOENT" || code === "ENOTDIR" ? { kind: "absent" } : {
			kind: "unreadable",
			reason: `${normalized} cannot be inspected (${code})`
		};
	}
	if (workspaceRoot === void 0) return {
		kind: "unreadable",
		reason: `${normalized} cannot be verified against the workspace root`
	};
	const inside = resolvesInside(workspaceRoot, absolute);
	if (inside === void 0) return {
		kind: "unreadable",
		reason: `${normalized} cannot be resolved (broken or cyclic link)`
	};
	if (!inside) return {
		kind: "unreadable",
		reason: `${normalized} resolves outside the workspace; refusing to read it`
	};
	if (stats.isSymbolicLink()) try {
		stats = statSync(absolute);
	} catch (error) {
		return {
			kind: "unreadable",
			reason: `${normalized} symlink target cannot be inspected (${errorCode(error)})`
		};
	}
	if (stats.isDirectory()) return { kind: "directory" };
	if (!stats.isFile()) return {
		kind: "unreadable",
		reason: `${normalized} is not a regular file`
	};
	try {
		const { sha256, size } = hashFileConstantMemory(absolute);
		return {
			kind: "file",
			digest: {
				path: normalized,
				present: true,
				sha256,
				size,
				mtimeMs: stats.mtimeMs
			}
		};
	} catch (error) {
		return {
			kind: "unreadable",
			reason: `${normalized} cannot be read (${errorCode(error)})`
		};
	}
}
function isSkipped(relativePath) {
	return relativePath.split("/").some((segment) => SKIPPED_SEGMENTS.has(segment)) || isDefaultExcludedPath(relativePath);
}
function walkDirectory(input) {
	if (input.prefix !== "") {
		if (input.workspaceRoot === void 0) {
			input.gap(`${input.pattern}: the workspace root cannot be resolved, so it is not enumerated`);
			return;
		}
		let inside;
		try {
			inside = insideRoot(input.workspaceRoot, realpathSync(join(input.workspace, input.prefix)));
		} catch (error) {
			if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") {
				input.gap(`${input.pattern}: ${input.prefix} does not exist, so the scope could not be enumerated`);
				return;
			}
			inside = void 0;
		}
		if (inside === void 0) {
			input.gap(`${input.pattern}: ${input.prefix} cannot be resolved (broken or cyclic link); refusing to enumerate it`);
			return;
		}
		if (!inside) {
			input.gap(`${input.pattern}: ${input.prefix} resolves outside the workspace; refusing to enumerate it`);
			return;
		}
	}
	const queue = input.prefix === "" ? [""] : [input.prefix];
	while (queue.length > 0) {
		const current = queue.shift();
		let entries;
		try {
			entries = readdirSync(join(input.workspace, current), { withFileTypes: true });
		} catch (error) {
			input.gap(`${input.pattern}: cannot list ${current === "" ? "." : current} (${errorCode(error)})`);
			continue;
		}
		for (const entry of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
			const relativePath = `${current === "" ? "" : `${current}/`}${entry.name}`;
			if (entry.isSymbolicLink()) continue;
			if (isSkipped(relativePath)) continue;
			if (entry.isDirectory()) {
				queue.push(relativePath);
				continue;
			}
			if (!entry.isFile()) continue;
			if (input.full()) {
				input.gap(`${input.pattern}: stopped at the 200-file cap, so its contents are only partially recorded`);
				return;
			}
			input.push(relativePath);
		}
	}
}
/**
* Read a declared scope: expand directory patterns to their current files,
* keep explicitly named paths even when they do not exist (a later creation is
* drift too), and report every part that could not be fully resolved.
*/
function readArtifactScope(workspace, patterns) {
	const workspaceRoot = workspaceRootOf(workspace);
	const gaps = [];
	const concrete = [];
	const seen = /* @__PURE__ */ new Set();
	const full = () => concrete.length >= 200;
	const push = (path) => {
		if (seen.has(path)) return;
		seen.add(path);
		concrete.push(path);
	};
	const gap = (pattern, reason) => {
		if (gaps.some((item) => item.pattern === pattern && item.reason === reason)) return;
		gaps.push({
			pattern,
			reason
		});
	};
	for (const raw of patterns) {
		if (typeof raw !== "string") continue;
		const trimmed = raw.trim();
		const posix = trimmed.replaceAll("\\", "/");
		const directory = posix.endsWith("/") || posix === ".";
		const normalized = normalizeWorkspacePath(raw);
		if (normalized === void 0) {
			gap(trimmed, "not a workspace-relative path (absolute paths and \"..\" can never match scope)");
			continue;
		}
		if (!directory) {
			if (normalized === "") {
				gap(trimmed, "empty path is not a file; use \".\" for the whole workspace");
				continue;
			}
			if (full()) {
				gap(trimmed, `stopped at the 200-path cap, so the scope is only partially recorded`);
				continue;
			}
			push(normalized);
			continue;
		}
		const rootAnchored = posix === "." || posix === "./" || posix.startsWith("./");
		if (normalized === "" && !rootAnchored) {
			gap(trimmed, "unresolved directory pattern; use \"./\" explicitly for the workspace root");
			continue;
		}
		if (full()) {
			gap(trimmed, `stopped at the 200-path cap, so its contents are only partially recorded`);
			continue;
		}
		walkDirectory({
			workspace,
			workspaceRoot,
			pattern: trimmed,
			prefix: normalized,
			push,
			gap: (reason) => gap(trimmed, reason),
			full
		});
	}
	const artifacts = [];
	for (let index = 0; index < concrete.length; index += 1) {
		const normalized = concrete[index];
		const outcome = inspectPath(workspaceRoot, workspace, normalized);
		if (outcome.kind === "file") {
			artifacts.push(outcome.digest);
			continue;
		}
		if (outcome.kind === "directory") {
			walkDirectory({
				workspace,
				workspaceRoot,
				pattern: normalized,
				prefix: normalized,
				push,
				gap: (reason) => gap(normalized, reason),
				full
			});
			continue;
		}
		if (outcome.kind === "absent") {
			artifacts.push({
				path: normalized,
				present: false
			});
			continue;
		}
		artifacts.push({
			path: normalized,
			present: false,
			unreadable: true,
			reason: outcome.reason
		});
	}
	return {
		artifacts: artifacts.sort((a, b) => a.path.localeCompare(b.path)),
		gaps
	};
}
/**
* Read the current bytes of workspace-relative paths (directories expand).
* Illegal and unreadable paths are reported, never silently dropped.
*/
function digestWorkspacePaths(workspace, paths) {
	return readArtifactScope(workspace, paths).artifacts;
}
/**
* Does this workspace-relative path currently exist as a file or directory?
* Uses the same containment rules as the digest reader: a symlink that leaves
* the workspace is not "an existing workspace path".
*/
function workspacePathExists(workspace, path) {
	const normalized = normalizeWorkspacePath(path);
	if (normalized === void 0) return false;
	const outcome = inspectPath(workspaceRootOf(workspace), workspace, normalized);
	return outcome.kind === "file" || outcome.kind === "directory";
}
/**
* Read one coherent snapshot of the given scope patterns. Directory patterns
* expand to the files they currently contain; a pattern naming a path that
* does not exist is recorded as `present: false` so a later creation or
* deletion is visible as drift, and any incomplete coverage is carried in
* `gaps`.
*/
function snapshotWorkspacePaths(workspace, patterns) {
	const at = Date.now();
	const { artifacts, gaps } = readArtifactScope(workspace, patterns);
	return {
		at,
		artifacts,
		...gaps.length === 0 ? {} : { gaps }
	};
}
//#endregion
//#region src/integrations/metasteer-teams/workspace-audit.ts
/**
* The single workspace audit shared by every surface that reports a delivery
* or quality-loop conclusion.
*
* `metasteer_teams_status`, the activity-panel route and any Web API consumer must
* read the same current bytes: if only one of them compared recorded verdicts
* against the workspace, the other would keep advertising a passing gate over
* a revision no review ever saw (issue #161).
*
* The audit consumes the artifact reader's *complete* result — digests, the
* enumeration gaps and unreadable paths — because a partial read must never
* look like a clean one: a scope that outgrew its cap after the review would
* otherwise be reported as fully verified.
* @module metasteer-teams/workspace-audit
*/
/**
* Read the current workspace bytes a team's recorded verdicts and generated
* work orders depend on.
* @param workspace - absolute path of the owning workspace.
* @param team - the durable team record.
* @returns digests of every recorded path, the current contents of the scopes
* the verdicts bound (so a new file cannot slip into a broad scope), and every
* gap that makes this audit incomplete.
*/
function auditTeamWorkspace(workspace, team) {
	const paths = deliveryArtifactPaths(team);
	const scopePatterns = deliveryScopePatterns(team);
	const pathRead = paths.length === 0 ? {
		artifacts: [],
		gaps: []
	} : readArtifactScope(workspace, paths);
	const scopeRead = scopePatterns.length === 0 ? {
		artifacts: [],
		gaps: []
	} : readArtifactScope(workspace, scopePatterns);
	const gaps = [...pathRead.gaps, ...scopeRead.gaps];
	const seen = new Set(gaps.map((gap) => `${gap.pattern}\u0000${gap.reason}`));
	const recordGap = (pattern, reason) => {
		const key = `${pattern}\u0000${reason}`;
		if (seen.has(key)) return;
		seen.add(key);
		gaps.push({
			pattern,
			reason
		});
	};
	for (const artifact of [...pathRead.artifacts, ...scopeRead.artifacts]) if (artifact.unreadable === true) recordGap(artifact.path, artifact.reason ?? "path could not be read");
	return {
		artifacts: pathRead.artifacts,
		expandedScope: scopeRead.artifacts.map((artifact) => ({
			path: artifact.path,
			present: artifact.present
		})),
		...gaps.length === 0 ? {} : { gaps }
	};
}
//#endregion
//#region src/integrations/metasteer-teams/mailbox.ts
const PREFIX = "MetasteerTeams inbox receipt: ";
function isCurrentMail(team, message) {
	if (message.discardedAt !== void 0) return false;
	if (message.sourceAttemptId !== void 0 && !team.tasks.some((task) => task.id === message.sourceTaskId && task.attemptId === message.sourceAttemptId && task.assignee === message.from && (message.sourceTaskStatus === void 0 || ![
		"completed",
		"failed",
		"cancelled"
	].includes(task.status) || message.sourceTaskStatus === task.status))) return false;
	if (message.attemptId === void 0) return true;
	return team.tasks.some((task) => task.id === message.taskId && task.attemptId === message.attemptId && task.assignee === message.to && (task.status === "claimed" || task.status === "in_progress"));
}
/** Include structured provenance even in the status-tool fallback presentation. */
function mailboxContent(message) {
	return (message.sourceTaskId === void 0 ? "" : `[Source task ${message.sourceTaskId}, attempt_id ${message.sourceAttemptId}${message.sourceTaskStatus === void 0 ? "" : `, status=${message.sourceTaskStatus}`}]\n`) + message.content;
}
function mailboxBody(recipient, messages) {
	return messages.map((message) => recipient === "captain" ? `MetasteerTeams message from member ${message.from}:\n\n${mailboxContent(message)}` : `MetasteerTeams message from ${message.from}${message.attemptId === void 0 ? "" : ` for task ${message.taskId}, attempt_id ${message.attemptId}`}:\n\n${mailboxContent(message)}`).join("\n\n");
}
/** Fallback reads must enforce the same current-generation rule as live admission. */
async function readCurrentMailbox(root, teamId, recipient, onMalformed) {
	return withTeamLock(`team:${root}:${teamId}`, async () => {
		const team = await readTeam(root, teamId);
		if (team === void 0) return [];
		const messages = await readUnreadMailbox(root, teamId, recipient, onMalformed);
		await discardMailboxMessages(root, teamId, recipient, messages.filter((message) => !isCurrentMail(team, message)).map((message) => message.id));
		return messages.filter((message) => isCurrentMail(team, message));
	});
}
function mailboxPrompt(teamId, recipient, messages) {
	return PREFIX + JSON.stringify({
		teamId,
		recipient,
		ids: messages.map((message) => message.id)
	}) + "\n\n" + mailboxBody(recipient, messages);
}
function parseReceipt(text) {
	if (!text.startsWith(PREFIX)) return void 0;
	try {
		const value = JSON.parse(text.slice(30).split("\n")[0]);
		if (typeof value !== "object" || value === null) return void 0;
		const raw = value;
		if (typeof raw["teamId"] !== "string" || typeof raw["recipient"] !== "string" || !Array.isArray(raw["ids"]) || !raw["ids"].every((id) => typeof id === "string")) return void 0;
		if (raw["teamId"] !== sanitizeKey(raw["teamId"])) return void 0;
		return {
			teamId: raw["teamId"],
			recipient: raw["recipient"],
			ids: raw["ids"]
		};
	} catch {
		return;
	}
}
/** Only messages actually admitted to this recipient's step become read. */
function installMailboxAdmission(ctx, stateDir) {
	ctx.on("agent/pre-step", async (payload, next) => {
		const decision = await next();
		if (decision.kind !== "enter") return decision;
		const root = join(payload.agent.session.header.cwd ?? process.cwd(), stateDir);
		const successfulSettlements = new Set(decision.messages.flatMap((input) => {
			const source = input.source;
			return source?.kind === "subagent-settled" && source.summary === `Background subagent ${source.senderSessionId} finished and will do no further work unless you send it more.` ? [source.senderSessionId] : [];
		}));
		const redundantSettlements = /* @__PURE__ */ new Set();
		if (successfulSettlements.size > 0) try {
			const owned = await findTeamByCaptain(root, payload.agent.id, await leadIdentityOfAsync(ctx, payload.agent.session));
			if (owned !== void 0) await withTeamLock(`team:${root}:${owned.id}`, async () => {
				const team = await readTeam(root, owned.id);
				if (team === void 0 || !await sessionLeadsTeamAsync(ctx, team, payload.agent.id) || team.halted) return;
				const reports = await readMailbox(root, team.id, CAPTAIN_KEY);
				for (const member of team.members) {
					if (!successfulSettlements.has(member.id) || member.status === "removed" || member.stopping) continue;
					const tasks = team.tasks.filter((task) => task.assignee === member.name);
					if (tasks.some((task) => task.status === "claimed" || task.status === "in_progress")) continue;
					const latest = tasks.filter((task) => (task.attempt ?? 0) > 0 || task.status === "completed").sort((a, b) => b.updatedAt - a.updatedAt)[0];
					if (latest?.status === "completed" && reports.some((report) => report.from === member.name && report.ts >= latest.updatedAt && report.discardedAt === void 0 && (report.deliveredAt !== void 0 || report.readAt !== void 0))) redundantSettlements.add(member.id);
				}
			});
		} catch (error) {
			ctx.logger?.warn(`metasteer-teams: mailbox admission degraded to plain pass-through for agent ${payload.agent.id}: could not read team state under ${root} (a team.json may be corrupt or unreadable): ${String(error)}`);
			return decision;
		}
		const batches = /* @__PURE__ */ new Map();
		const inputs = decision.messages.map((input) => {
			const receipt = input.content.flatMap((block) => block.type === "text" ? [parseReceipt(block.text)] : []).find((value) => value !== void 0);
			if (receipt === void 0) return { input };
			const key = JSON.stringify([receipt.teamId, receipt.recipient]);
			let batch = batches.get(key);
			if (batch === void 0) {
				batch = {
					receipt,
					ids: /* @__PURE__ */ new Set(),
					current: /* @__PURE__ */ new Map()
				};
				batches.set(key, batch);
			}
			for (const id of receipt.ids) batch.ids.add(id);
			return {
				input,
				receipt,
				batch
			};
		});
		for (const batch of batches.values()) {
			const { receipt } = batch;
			try {
				await withTeamLock(`team:${root}:${receipt.teamId}`, async () => {
					const team = await readTeam(root, receipt.teamId);
					if (team === void 0) return;
					const isCaptainRecipient = receipt.recipient === "captain" && await sessionLeadsTeamAsync(ctx, team, payload.agent.id);
					const recipientId = receipt.recipient === "captain" ? team.captainSessionId : team.members.find((member) => member.name === receipt.recipient && member.status !== "removed" && member.stopping !== true)?.id;
					if (!isCaptainRecipient && recipientId !== payload.agent.id) return;
					const selected = (await readMailbox(root, team.id, receipt.recipient)).filter((message) => batch.ids.has(message.id));
					const current = selected.filter((message) => message.readAt === void 0 && isCurrentMail(team, message));
					await discardMailboxMessages(root, team.id, receipt.recipient, selected.filter((message) => !isCurrentMail(team, message)).map((message) => message.id));
					await acknowledgeMailbox(root, team.id, receipt.recipient, current.map((message) => message.id));
					batch.current = new Map(current.map((message) => [message.id, message]));
				});
			} catch (error) {
				batch.failed = true;
				ctx.logger?.warn(`metasteer-teams: mailbox admission degraded to plain pass-through for agent ${payload.agent.id}: could not read team "${receipt.teamId}" (state under ${root} may be corrupt or unreadable, recipient ${receipt.recipient} mail left unacked): ${String(error)}`);
			}
		}
		const admitted = [];
		for (const { input, receipt, batch } of inputs) {
			if (input.source?.kind === "subagent-settled" && redundantSettlements.has(input.source.senderSessionId) && input.source.summary === `Background subagent ${input.source.senderSessionId} finished and will do no further work unless you send it more.`) continue;
			if (receipt === void 0 || batch === void 0 || batch.failed === true) {
				admitted.push(input);
				continue;
			}
			const messages = [];
			for (const id of receipt.ids) {
				const message = batch.current.get(id);
				if (message === void 0) continue;
				batch.current.delete(id);
				messages.push(message);
			}
			if (messages.length > 0) admitted.push({
				...input,
				content: [{
					type: "text",
					text: mailboxBody(receipt.recipient, messages)
				}]
			});
		}
		if (decision.messages.length > 0 && admitted.length === 0) {
			const events = sessionOwnEvents(payload.agent.session);
			let continuing = false;
			for (let i = events.length - 1; i >= 0; i--) {
				const event = events[i];
				if (event.type === "step/start" && event.data.turn === payload.turn) {
					continuing = true;
					break;
				}
				if (event.type === "turn/start") break;
			}
			if (!continuing) return { kind: "reject" };
		}
		return {
			...decision,
			messages: admitted
		};
	});
}
/**
* Restore the SessionId brand on a value that round-tripped through the
* durable team file. The brand is erased by JSON serialization; the value
* originated from `startContinuable`/`agent.id`, so this cast is the boundary
* restoration, not a new assertion.
*/
function brandedSessionId(value) {
	return value;
}
/**
* Compose one member route from request, plugin configuration and the captain
* session, without performing any I/O. This is the single place where the
* precedence between the captain's route and a configured member default is
* decided, so a configured model can never be silently paired with whichever
* provider the captain happens to sit on (issue #189).
*
* Precedence: explicit request > plugin configuration > captain session. Model
* ids are used verbatim: a `/` inside a model id is part of that id and is
* never treated as a provider separator.
*
* `derivedProvider` is true only for a bare configured `memberModel` with no
* provider anywhere, which is the one shape whose owner must come from the
* provider catalogs.
* @param request - the captain-supplied and plugin-configured route halves.
* @param captain - the captain's current session route.
* @returns the composed route, or `undefined` when a half cannot be determined.
*/
function composeMemberRoute(request, captain) {
	const explicitProvider = request.provider?.trim();
	const explicitModel = request.model?.trim();
	const configuredModel = request.defaultModel?.trim();
	const configuredProvider = request.defaultProvider?.trim();
	if (explicitProvider !== void 0 && explicitModel === void 0) return void 0;
	if (explicitProvider === "" || explicitModel === "" || configuredModel === "" || configuredProvider === "") return void 0;
	const providerValue = explicitProvider ?? configuredProvider ?? captain.provider;
	const providerSource = explicitProvider !== void 0 ? "request" : configuredProvider !== void 0 ? "config" : "captain";
	const modelValue = explicitModel ?? configuredModel ?? captain.model;
	const modelSource = explicitModel !== void 0 ? "request" : configuredModel !== void 0 ? "config" : "captain";
	return {
		provider: {
			value: providerValue,
			source: providerSource
		},
		model: {
			value: modelValue,
			source: modelSource
		},
		derivedProvider: providerSource === "captain" && modelSource === "config"
	};
}
/**
* Validate a resolved roster against every provider catalog before any child
* session is created. Catalogs are advisory when empty (some adapters accept
* dynamic model ids), but a non-empty catalog is authoritative enough to
* catch a typo that would otherwise boot a child and fail on its first turn.
*/
async function validateMemberLlmSelections(ctx, selections, signal) {
	const catalogs = /* @__PURE__ */ new Map();
	for (const selection of selections) {
		if (signal?.aborted === true) throw signal.reason ?? /* @__PURE__ */ new Error("member model validation was cancelled");
		let catalog = catalogs.get(selection.provider);
		if (catalog === void 0) {
			catalog = await ctx.llm.listModels(selection.provider);
			catalogs.set(selection.provider, catalog);
		}
		if (catalog.length === 0 || catalog.some((model) => model.id === selection.model)) continue;
		const available = catalog.slice(0, 8).map((model) => model.id).join(", ");
		throw new Error(`unknown member model "${selection.model}" for provider "${selection.provider}"${available === "" ? "" : ` (available: ${available}${catalog.length > 8 ? ", …" : ""})`}`);
	}
}
const MEMBER_LABEL_PREFIX = "metasteer-teams:";
const FALLBACK_FAILURE_CODES = /* @__PURE__ */ new Set([
	"QUOTA",
	"RATE_LIMIT",
	"AUTH",
	"MISSING_CREDENTIAL",
	"NO_ADAPTER"
]);
function isFallbackFailureCode(code) {
	return FALLBACK_FAILURE_CODES.has(code);
}
/** Pure state transition used by the request-error handler and TDD tests. */
function selectFallbackRoute(current, fallback, failureCode, alreadySwitched) {
	if (alreadySwitched || fallback === void 0 || !isFallbackFailureCode(failureCode)) return {
		retry: false,
		switched: alreadySwitched,
		selection: current
	};
	return {
		retry: true,
		switched: true,
		selection: fallback
	};
}
/** Deliver a durable member report to the live captain at its next model step. */
function steerCaptainReport(captain, from, content, receipt) {
	try {
		captain.steer(createUserMessage({
			content: [{
				type: "text",
				text: receipt ?? `MetasteerTeams message from member ${from}:\n\n${content}`
			}],
			source: metasteerTeamsSource({ kind: "metasteer-teams" }, observedSessionFormatVersion(captain))
		}));
		return true;
	} catch {
		return false;
	}
}
/**
* Classify a final member turn failure against the durable record. Pure, so the
* policy is testable without a lock or a Harness.
*
* A failure may only mutate the attempt the plugin actually observed. When that
* attempt is gone — the member moved on to newer work, the task was
* reassigned to a newer attempt, or the member generation was replaced — the
* late error carries no authority and stays silent. When the failure belongs to
* the current generation but its work already settled, the task and member are
* left exactly as they are and only a durable captain note is added: otherwise
* an operator cannot tell a clean run from one whose member's last turn died
* (429, auth failure, crash) after the delivery landed (issue #205).
* @param observed - the live member/task capability captured at the error event.
* @param current - the current durable member record and open task, if any.
* @returns the disposition for this failure.
*/
function classifyMemberFailure(observed, current) {
	const member = current.member;
	if (member === void 0 || member.id !== observed.memberId) return "ignored";
	const task = current.task;
	if (task === void 0) return "noted_settled";
	if (task.id !== observed.task?.id || task.attemptId !== observed.task?.attemptId || task.attempt !== observed.task?.attempt) return "ignored";
	return "failed_attempt";
}
/**
* The surviving durable record of the capability observed at the error event,
* or `undefined` when there is nothing honest to say about it.
*
* A task is only described as *settled* when its durable status is terminal
* (`completed`/`failed`/`cancelled`). A non-terminal record — for example a task
* that was claimed and then unclaimed or reassigned while the error was queued —
* must fall back to the plain "no open attempt" wording instead of implying a
* delivery landed.
*/
function settledTaskRecord(observed, tasks) {
	if (observed === void 0) return void 0;
	const record = tasks.find((candidate) => candidate.id === observed.id);
	if (record === void 0) return void 0;
	return TERMINAL_TASK_STATUSES.includes(record.status) ? record : void 0;
}
/**
* Build the durable captain note for one recorded failure. Pure, so the wording
* boundaries are testable without a lock or a Harness.
* @param memberName - the member that failed.
* @param summary - the failure message plus its code.
* @param disposition - what the failure was allowed to do.
* @param task - the open attempt that was failed, when there was one.
* @param settledRecord - the terminal record of the observed task, when it exists.
* @returns the exact message the captain will read.
*/
function memberFailureMessage(memberName, summary, disposition, task, settledRecord) {
	const head = `Member "${memberName}" hit an unrecoverable turn failure: ${summary}.`;
	if (disposition === "failed_attempt" && task !== void 0) return `${head} Task ${task.id} ("${task.subject}") was marked failed; reassign it or retry when ready.`;
	if (settledRecord === void 0) return disposition === "noted_settled" ? `${head} No open attempt was owned; no task state was changed.` : `${head} No open attempt was owned.`;
	return settledRecord.status === "completed" ? `${head} Task ${settledRecord.id} ("${settledRecord.subject}") had already completed; its state and output were left unchanged. This member's last turn died after its work landed.` : `${head} Task ${settledRecord.id} ("${settledRecord.subject}") was already closed as ${settledRecord.status}; its record was left unchanged. This member's last turn died after that task had closed.`;
}
/** Record a final turn failure, never an intermediate request retry. */
async function failMemberOpenAttempt(ctx, stateRoot, teamId, memberName, failure, fallbackSession, observed) {
	const summary = `${failure.message} (code ${failure.code})`;
	const lockKey = `team:${stateRoot}:${teamId}`;
	const prepared = await withTeamLock(lockKey, async () => {
		const team = await readTeam(stateRoot, teamId);
		if (team === void 0 || team.halted === true || team.captainSessionId !== observed.captainSessionId) return;
		const member = team.members.find((candidate) => candidate.name === memberName && candidate.id === observed.memberId);
		const task = team.tasks.find((candidate) => candidate.assignee === memberName && (candidate.status === "claimed" || candidate.status === "in_progress"));
		const disposition = classifyMemberFailure(observed, {
			member,
			task,
			observedRecord: observed.task === void 0 ? void 0 : team.tasks.find((candidate) => candidate.id === observed.task.id)
		});
		if (disposition === "ignored") return;
		if (disposition === "failed_attempt" && task !== void 0) {
			task.status = "failed";
			task.output = summary;
			task.updatedAt = Date.now();
		}
		if (member !== void 0 && ctx.agents.get(brandedSessionId(member.id))?.status !== "running") member.status = "idle";
		const settledRecord = disposition === "noted_settled" ? settledTaskRecord(observed.task, team.tasks) : void 0;
		const message = {
			...createMessage(memberName, CAPTAIN_KEY, memberFailureMessage(memberName, summary, disposition, task, settledRecord)),
			deliveryClaimedAt: Date.now()
		};
		if (disposition === "failed_attempt") await writeTeam(stateRoot, team);
		await appendMailbox(stateRoot, team.id, CAPTAIN_KEY, message);
		if (disposition === "failed_attempt" && task !== void 0) appendTeamEvent(ctx, captainSessionOf(ctx, team.captainSessionId, fallbackSession), "metasteer-teams/task-updated", {
			teamId,
			taskId: task.id,
			status: task.status,
			assignee: memberName,
			output: task.output
		});
		appendTeamEvent(ctx, captainSessionOf(ctx, team.captainSessionId, fallbackSession), "metasteer-teams/message-sent", {
			teamId: team.id,
			messageId: message.id,
			from: memberName,
			to: CAPTAIN_KEY,
			content: message.content,
			ts: message.ts
		});
		return {
			captainSessionId: team.captainSessionId,
			message
		};
	});
	if (prepared === void 0) return false;
	const captain = nearestLiveLead(ctx, { captainSessionId: prepared.captainSessionId });
	const delivered = captain !== void 0 && steerCaptainReport(captain, memberName, prepared.message.content, mailboxPrompt(teamId, "captain", [prepared.message]));
	await withTeamLock(lockKey, () => delivered ? markMailboxDelivered(stateRoot, teamId, CAPTAIN_KEY, [prepared.message.id]) : releaseMailboxDelivery(stateRoot, teamId, CAPTAIN_KEY, [prepared.message.id]));
	return true;
}
async function updateFallbackState(stateRoot, teamId, memberName, fallback, ctx) {
	await withTeamLock(`team:${stateRoot}:${teamId}`, async () => {
		const team = await readTeam(stateRoot, teamId);
		if (team === void 0) return;
		const member = team.members.find((candidate) => candidate.name === memberName);
		if (member === void 0) return;
		member.activeProvider = fallback.provider;
		member.activeModel = fallback.model;
		member.fallbackActive = true;
		await writeTeam(stateRoot, team);
	});
}
function pendingSelectionKey(parentSessionId, label) {
	return `${parentSessionId}\u0000${label}`;
}
function selectionFromMember(member) {
	if (member?.provider === void 0 || member.model === void 0) return void 0;
	const provider = (member.activeProvider ?? member.provider).trim();
	const model = (member.activeModel ?? member.model).trim();
	if (provider === "" || model === "") return void 0;
	const reasoningEffort = member.fallbackActive === true ? void 0 : member.reasoningEffort?.trim();
	return {
		provider,
		model,
		...reasoningEffort === void 0 || reasoningEffort === "" ? {} : { reasoningEffort },
		...member.fallback === void 0 || member.fallbackActive === true ? {} : { fallback: member.fallback }
	};
}
function modelSelection(selection) {
	return {
		provider: selection.provider,
		model: selection.model,
		...selection.reasoningEffort === void 0 ? {} : { reasoningEffort: ReasoningEffortId(selection.reasoningEffort) }
	};
}
/**
* Resolve one member's complete model selection. Ordinary members snapshot the
* captain's current request route and reasoning effort. When provider or model
* changes, effort is intentionally omitted so the target model materializes
* its own default instead of receiving an adapter-owned id from another route.
* An explicit effort overrides either policy; the sentinel "default" also
* selects the target model's default. The final effort is validated against
* the target model before a child is created.
*
* A configured `memberModel` is a route preference, not a blind model-id
* override: it is paired with `memberLlmProvider` (or its own `provider/model`
* form) when configured, and when only a bare model id is configured it is
* adopted by the captain's provider only if that provider actually advertises
* it. Otherwise the catalog decides: exactly one advertising provider wins,
* none or several produce an actionable error listing them (issue #189). A
* provider the caller *named* — explicitly or via configuration — is never
* silently switched away from.
*/
async function resolveMemberLlmSelection(ctx, captain, request, signal) {
	const explicitProvider = request.provider?.trim();
	const explicitModel = request.model?.trim();
	const defaultModel = request.defaultModel?.trim();
	const defaultProvider = request.defaultProvider?.trim();
	const explicitEffort = request.reasoningEffort?.trim();
	const fallback = request.fallback;
	if (request.provider !== void 0 && explicitProvider === "") throw new Error("member LLM provider must not be empty");
	if (request.model !== void 0 && explicitModel === "") throw new Error("member model must not be empty");
	if (request.defaultModel !== void 0 && defaultModel === "") throw new Error("configured memberModel must not be empty");
	if (request.defaultProvider !== void 0 && defaultProvider === "") throw new Error("configured memberLlmProvider must not be empty");
	if (request.reasoningEffort !== void 0 && explicitEffort === "") throw new Error("member reasoning effort must not be empty");
	if (explicitProvider !== void 0 && explicitModel === void 0) throw new Error("an explicit member LLM provider requires an explicit member model");
	const current = captain.session.requestHeader()?.config;
	const currentProvider = current?.provider ?? captain.options.provider;
	const currentModel = current?.model ?? captain.options.model;
	if (currentProvider === void 0 || currentModel === void 0) throw new Error("cannot resolve the member LLM route from the current captain session");
	const composed = composeMemberRoute({
		provider: request.provider,
		model: request.model,
		defaultModel,
		defaultProvider
	}, {
		provider: currentProvider,
		model: currentModel
	});
	if (composed === void 0) throw new Error("cannot resolve the member LLM route from the current captain session");
	const provider = composed.derivedProvider ? await resolveMemberModelOwner(ctx, currentProvider, composed.model.value, signal) : composed.provider.value;
	const model = composed.model.value;
	const reasoningEffort = explicitEffort === void 0 ? provider === currentProvider && model === currentModel ? current?.reasoningEffort : void 0 : explicitEffort === "default" ? void 0 : ReasoningEffortId(explicitEffort);
	let resolved;
	try {
		resolved = await ctx.llm.resolveCallConfig({
			provider,
			model,
			...reasoningEffort === void 0 ? {} : { reasoningEffort }
		}, signal);
	} catch (error) {
		throw new Error(describeMemberRouteFailure(provider, model, error), { cause: error });
	}
	return {
		provider: resolved.provider,
		model: resolved.model,
		...resolved.reasoningEffort === void 0 ? {} : { reasoningEffort: String(resolved.reasoningEffort) },
		...fallback === void 0 ? {} : { fallback }
	};
}
/**
* Pick the provider that owns a configured bare model id when the captain's
* provider does not advertise it. Only an unambiguous owner is accepted: zero
* advertising providers and several advertising providers both fail with the
* catalog, because guessing between real providers changes which account and
* quota the user's members run on (issue #189).
* @returns the resolved provider id.
*/
async function resolveMemberModelOwner(ctx, captainProvider, model, signal) {
	const listProviders = ctx.llm.listProviders;
	if (typeof listProviders !== "function") return captainProvider;
	const owners = [];
	for (const provider of listProviders.call(ctx.llm)) {
		if (signal?.aborted === true) throw signal.reason ?? /* @__PURE__ */ new Error("member model resolution was cancelled");
		const catalog = await ctx.llm.listModels(provider.id);
		if (catalog.length === 0) continue;
		if (catalog.some((candidate) => candidate.id === model)) owners.push(provider.id);
	}
	if (owners.includes(captainProvider)) return captainProvider;
	if (owners.length === 1) return owners[0];
	if (owners.length === 0) throw new Error(`no configured provider advertises the member model "${model}". The captain's provider "${captainProvider}" does not serve it either. Name the owner explicitly with memberLlmProvider, or pass provider + model to metasteer_teams_add_member.`);
	throw new Error(`the member model "${model}" is advertised by ${owners.length} providers (${owners.join(", ")}), so its owner is ambiguous. Name it explicitly with memberLlmProvider, or pass provider + model to metasteer_teams_add_member.`);
}
/** Turn a raw adapter failure into an actionable, route-naming error. */
function describeMemberRouteFailure(provider, model, error) {
	const message = error instanceof Error ? error.message : String(error);
	const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
	const hint = code === "UNKNOWN_MODEL" || code === "NO_ADAPTER" || code === "INVALID_CONFIG" ? " The member route was composed from the captain's session and the plugin configuration; set memberLlmProvider when the configured member model belongs to a different provider than the captain's session." : "";
	return `cannot use the member LLM route "${provider}/${model}": ${message}${code === "" ? "" : ` (code ${code})`}.${hint}`;
}
/**
* Install the member selection bridge for every fresh or cold-resumed
* continuable child. Fresh creation reads the pending in-memory selection;
* cold resume restores the same selection from the owning team's durable
* record. Legacy members without a complete saved route retain Harness's
* descriptor provider/model behavior.
*/
function installMemberSelectionRuntime(ctx, stateDir, onFailureSettled) {
	const pending = /* @__PURE__ */ new Map();
	const pendingSetup = /* @__PURE__ */ new Map();
	installContinuableMemberSetup(ctx, (childCtx, child) => {
		const descriptor = foldSubagentDescriptor(sessionOwnEvents(child.session));
		if (descriptor?.mode !== "continuable" || !descriptor.label.startsWith(MEMBER_LABEL_PREFIX)) return () => void 0;
		const parentSessionId = child.session.header.parentSession;
		if (parentSessionId === void 0) return () => void 0;
		const identity = descriptor.label.slice(16);
		const separator = identity.indexOf(":");
		if (separator < 1 || separator === identity.length - 1) return () => void 0;
		const teamId = identity.slice(0, separator);
		const memberName = identity.slice(separator + 1);
		const workspace = child.session.header.cwd ?? process.cwd();
		const stateRoot = join(workspace, stateDir);
		const key = pendingSelectionKey(parentSessionId, descriptor.label);
		const disposeAdmission = childCtx.on("agent/pre-step", async (payload, next) => {
			if (payload.agent.id !== child.id) return next();
			if (!await withTeamLock(`team:${stateRoot}:${teamId}`, async () => {
				const team = await readTeam(stateRoot, teamId);
				return team?.captainSessionId === parentSessionId && team.phase !== "staged" && team.halted !== true && team.members.some((member) => member.id === child.id && member.name === memberName && member.status !== "removed" && member.stopping !== true) && !team.tasks.some((task) => task.reassigning === true && task.assignee === memberName);
			})) return { kind: "reject" };
			return next();
		});
		const savedTeam = pending.has(key) ? void 0 : readTeamSync(stateRoot, teamId);
		const savedMember = savedTeam?.captainSessionId === parentSessionId ? savedTeam.members.find((member) => member.id === child.id && member.name === memberName) : void 0;
		const setup = pendingSetup.get(key) ?? savedMember?.runtimeSetup;
		if (usesManagedActivations(ctx.subagents) && savedMember !== void 0 && setup === void 0 && descriptor.toolFilter === void 0) {
			disposeAdmission();
			throw new Error("metasteer-teams: saved member runtime setup is missing; refusing an unrestricted resume");
		}
		let disposeSetup = () => void 0;
		if (usesManagedActivations(ctx.subagents) && setup !== void 0) try {
			const stopFilter = childCtx.tools.restrict(setup.toolFilter);
			try {
				const stopPersona = childCtx.systemPrompt.section({
					name: "deployment:persona-prefix",
					order: childCtx.systemPrompt.getSectionOrder("DEPLOYMENT_PERSONA_PREFIX"),
					text: setup.persona
				});
				disposeSetup = () => {
					stopPersona();
					stopFilter();
				};
			} catch (error) {
				stopFilter();
				throw error;
			}
		} catch (error) {
			disposeAdmission();
			throw error;
		}
		const cleanupAdmission = () => {
			disposeSetup();
			disposeAdmission();
		};
		let selection = pending.get(key);
		if (selection === void 0) {
			const team = readTeamSync(stateRoot, teamId);
			if (team?.captainSessionId !== parentSessionId) return cleanupAdmission;
			const durableMember = team.members.find((member) => member.name === memberName);
			selection = selectionFromMember(durableMember);
			if (selection !== void 0 && (descriptor.agentProvider !== durableMember?.provider || descriptor.agentModel !== durableMember?.model)) throw new Error(`metasteer-teams: saved model route for member "${memberName}" does not match its subagent descriptor`);
		}
		let lastFailedTurn;
		const disposeFailure = childCtx.on("agent/error", async (payload) => {
			if (payload.agent.id !== child.id || payload.turn === lastFailedTurn) return;
			lastFailedTurn = payload.turn;
			try {
				const snapshot = readTeamSync(stateRoot, teamId);
				if (snapshot?.captainSessionId !== parentSessionId) return;
				if (snapshot.members.find((item) => item.id === child.id && item.name === memberName && item.status !== "removed") === void 0) return;
				const task = snapshot.tasks.find((item) => item.assignee === memberName && (item.status === "claimed" || item.status === "in_progress"));
				const failure = payload.error instanceof LlmError ? payload.error.failure : {
					code: "UNKNOWN",
					message: payload.error instanceof Error ? payload.error.message : String(payload.error)
				};
				if (!await failMemberOpenAttempt(ctx, stateRoot, teamId, memberName, failure, child.session, {
					captainSessionId: parentSessionId,
					memberId: child.id,
					task
				})) return;
				await child.whenIdle();
				await withTeamLock(`team:${stateRoot}:${teamId}`, async () => {
					const team = await readTeam(stateRoot, teamId);
					const current = team?.members.find((item) => item.id === child.id && item.name === memberName && item.status !== "removed");
					if (team?.captainSessionId !== parentSessionId || current === void 0 || child.status !== "idle") return;
					if (current.status !== "idle") {
						current.status = "idle";
						await writeTeam(stateRoot, team);
					}
				});
				await onFailureSettled?.(workspace, teamId, memberName);
			} catch (error) {
				ctx.logger.warn(`metasteer-teams: failed to record member turn failure: ${String(error)}`);
			}
		});
		if (selection === void 0) return () => {
			disposeFailure();
			cleanupAdmission();
		};
		const selectionRef = {
			current: modelSelection(selection),
			assembled: void 0
		};
		const disposeSelection = installModelSelection(childCtx, selectionRef);
		const fallback = selection.fallback;
		let switched = false;
		const disposeFallback = childCtx.on("agent/request-error", async (payload, next) => {
			if (payload.agent.id !== child.id || payload.signal.aborted) return next();
			const transition = selectFallbackRoute(selectionRef.current ?? {
				provider: selection.provider,
				model: selection.model
			}, fallback, payload.failure.code, switched);
			if (fallback !== void 0 && transition.retry) {
				switched = transition.switched;
				selectionRef.current = transition.selection;
				selectionRef.assembled = transition.selection;
				await updateFallbackState(stateRoot, teamId, memberName, fallback, ctx).catch((error) => {
					ctx.logger.warn(`metasteer-teams: failed to persist fallback route: ${String(error)}`);
				});
				ctx.logger.warn(`metasteer-teams: member ${child.id} switching to fallback ${fallback.provider}/${fallback.model} after ${payload.failure.code}`);
				return { kind: "retry" };
			}
			return next();
		});
		return () => {
			disposeFallback();
			disposeSelection();
			disposeFailure();
			cleanupAdmission();
		};
	});
	return {
		isPendingMember(agent) {
			const parent = agent.session.header.parentSession;
			const descriptor = foldSubagentDescriptor(sessionOwnEvents(agent.session));
			return parent !== void 0 && descriptor?.mode === "continuable" && pending.has(pendingSelectionKey(parent, descriptor.label));
		},
		async withPending(parentSessionId, label, selection, operation, setup) {
			const key = pendingSelectionKey(parentSessionId, label);
			if (pending.has(key)) throw new Error(`member model selection is already pending for "${label}"`);
			pending.set(key, selection);
			if (setup !== void 0) pendingSetup.set(key, setup);
			try {
				return await operation();
			} finally {
				pending.delete(key);
				pendingSetup.delete(key);
			}
		}
	};
}
function truncatedPersonaProtocol(protocol) {
	if (protocol === void 0 || protocol.trim() === "") return "(none)";
	if (protocol.length <= 400) return protocol;
	return `${protocol.slice(0, 400)}… [truncated]`;
}
function assignedNonTerminalCount(team, memberName) {
	return team.tasks.filter((task) => task.assignee === memberName && !TERMINAL_TASK_STATUSES.includes(task.status)).length;
}
/**
* The member's system prompt (persona), shadowing the deployment persona for
* that child. Self-contained: it replaces the whole persona section.
* Frozen at spawn: draft must already carry the Team goal and profile protocol.
* @param team - the team the member joined.
* @param member - the member record (name/role are read before spawning).
* @param stateDir - configured state directory, so the member can locate the
*   team files with its own file tools.
*/
function memberPersona(team, member, stateDir, executionPrompt) {
	const goal = team.description?.trim() || "(not provided)";
	const injectedPrompt = member.executionPrompt?.trim() || executionPrompt?.trim();
	const protocol = truncatedPersonaProtocol(team.profile?.protocol);
	return `You are ${member.name}, a member of the multi-agent team "${team.name}" running inside DeepSeek Harness MetasteerTeams. The captain leads the team; you are a worker member${member.role ? ` with the role: ${member.role}` : ""}.

Team context:
- Team id: ${team.id}
- Your name inside the team (use it as \`from\`/identity): ${member.name}
- Team goal: ${goal}
- Profile protocol: ${protocol}
${injectedPrompt === void 0 || injectedPrompt === "" ? "" : `- Execution guidance:
${injectedPrompt}
`}- The team state lives under ${stateDir}/${team.id}/ (team.json and inbox/*.jsonl). You may inspect these files read-only for diagnostics, but never edit them directly; use the metasteer_teams_* tools so JSON escaping and concurrent updates stay safe.
- The captain and your teammates reach you through messages. Coordination arrives at your nearest model step. Apply it to your current attempt; a task assignment starts a separate turn.
When you receive a task, treat the assignment prompt's dependency results as source material. Do not ignore them.

Working rules:
1. When you receive a task assignment, call metasteer_teams_claim_task with the task id. Keep the returned attempt_id: include it in every metasteer_teams_update_task call for that execution attempt. Then mark the task in_progress.
2. Work thoroughly with your available tools; do not cut corners.
3. When finishing a task:
   - use status=completed only when the task's success criteria are satisfied;
   - use status=failed when blocking findings or validation failures mean downstream work must not proceed;
   - include a concise output in either case;
   - a stale-attempt rejection means the captain reassigned or took over the task; stop touching that task and wait for new work.
   claimed cannot jump to completed. Mark in_progress first, then completed or failed.
   Include attempt_id on every update. Then report once as described below and become idle.
4. Send one short report with metasteer_teams_send_message (to=captain) when you complete a task or hit a blocker. Include source_task_id and source_attempt_id in task reports; a stale source rejection means stop, never relabel an old result with a new attempt. The captain is also your parent: this single message satisfies both reporting duties. Do not repeat it through the native send_message tool or send acknowledgments that add no new information.
5. To ask a teammate something, use metasteer_teams_send_message with to=<teammate name>; the message lands in their mailbox and wakes them directly — teammates talk to each other without the captain in the loop. The same applies to the captain (to=captain).
6. After your turn becomes idle, the shared task scheduler may assign your next ready task automatically. Never claim a second task while you still own unfinished work.
7. If you already own an open attempt (claimed or in_progress) and receive mail, treat it as guidance for that same attempt_id unless the mail explicitly tells you to stop or fail. Do not claim a new task in that turn.
8. Do not start a teammate's assigned task. Do not privately tell the next-stage member to start; the scheduler assigns unlocked work after you become idle.
9. You are a worker: do not create or delete teams, reassign tasks, or add/remove members — that is the captain's job.
10. Quality-gate kinds carry a contract (kind, objective, inScope, acceptance, verify). Stay inside inScope. Do not mark your own implementation as review pass. Review/requirements complete only with verdict=pass; needs_revision/reject must fail with findings. Mail is not a formal next review. Completed work must not be repeated to attach late evidence: call update_task on the original task with its attempt_id and acceptanceResults/commandsRun/evidence_note; supplements are append-only and cannot change its verdict.`;
}
/**
* The initial user message delivered when the member is created.
* Counts non-terminal tasks already assigned to this member on the in-memory draft.
* @param team - the team the member joined.
* @param memberName - canonical member name used to count assigned pending work.
*/
function memberWelcome(team, memberName) {
	const assigned = assignedNonTerminalCount(team, memberName);
	return `You have joined the team "${team.name}" as a member. Wait for an automatic assignment or a captain message.
Current team status: ${team.tasks.length} task(s), ${assigned} pending task(s) assigned to you.
Do not start work until the scheduler or captain assigns a task in this turn.`;
}
/**
* Spawn one member as a durable continuable subagent of the captain and fill
* `member.id` with its child session id. On failure nothing is persisted.
* @param ctx - the plugin context (injects `subagents`).
* @param config - member runtime knobs.
* @param selections - fresh/cold child model-selection bridge.
* @param llmSelection - resolved provider/model/reasoning snapshot.
* @param captain - the exact live captain agent (the calling agent).
* @param team - the team record (read-only here).
* @param member - the member draft whose `id` is filled on success.
* @param stateDir - configured state directory (for the persona).
* @param signal - caller cancellation, forwarded to the start.
* @param initialPrompt - first turn text; the welcome message when omitted.
* @param resolvedFilter - the member's effective tool filter (a selected
*   policy, or the legacy captain-only filter when the member has none). The
*   caller resolves it so `spawnMember` forwards exactly one immutable filter
*   to `startContinuable`.
* @param relaxableDeny - deny names the lenient retry may drop for this
*   member; the caller narrows it for a policy member so a name the owner
*   declared is never silently removed.
*/
async function spawnMember(ctx, config, selections, llmSelection, captain, team, member, stateDir, signal, initialPrompt, resolvedFilter, relaxableDeny) {
	const provider = ctx.subagents.getProvider(config.provider);
	if (provider === void 0) throw new Error(`metasteer-teams: no subagent provider "${config.provider}" is registered (available: ${ctx.subagents.list().join(", ") || "none"}) — check that the subagent provider row (e.g. subagent-spawn) is mounted in the composition`);
	if (provider.prepareContinuable === void 0) throw new Error(`metasteer-teams: provider "${config.provider}" does not support continuable members`);
	const legacyCapabilities = provider.capabilities;
	if (!usesManagedActivations(ctx.subagents) && !legacyCapabilities.persona) throw new Error(`metasteer-teams: provider "${config.provider}" cannot apply a member persona`);
	if (!usesManagedActivations(ctx.subagents) && !legacyCapabilities.toolFilter) throw new Error(`metasteer-teams: provider "${config.provider}" cannot restrict captain-only tools for members`);
	const label = `${MEMBER_LABEL_PREFIX}${team.id}:${member.name}`;
	const requestedFilter = resolvedFilter ?? memberToolFilter(config.maxDepth, restrictableToolNames(captain));
	let acceptedFilter = requestedFilter;
	member.id = (await startMemberWithLenientFilter((toolFilter) => {
		acceptedFilter = toolFilter;
		const setup = {
			persona: memberPersona(team, member, stateDir, config.executionPrompt),
			toolFilter
		};
		return selections.withPending(captain.id, label, llmSelection, () => startMember(ctx.subagents, {
			provider: config.provider,
			label,
			request: {
				prompt: [{
					type: "text",
					text: initialPrompt ?? memberWelcome(team, member.name)
				}],
				parent: captain,
				persona: memberPersona(team, member, stateDir, config.executionPrompt),
				toolFilter,
				agentOptions: {
					provider: llmSelection.provider,
					model: llmSelection.model,
					...llmSelection.reasoningEffort === void 0 ? {} : { reasoningEffort: ReasoningEffortId(llmSelection.reasoningEffort) }
				}
			},
			signal
		}), setup);
	}, requestedFilter, relaxableDeny)).childId;
	if (usesManagedActivations(ctx.subagents)) member.runtimeSetup = {
		persona: memberPersona(team, member, stateDir, config.executionPrompt),
		toolFilter: acceptedFilter
	};
	if (member.toolFilter !== void 0) member.toolFilter = { ...acceptedFilter };
}
/**
* Deliver one message to a member as its next FIFO turn. Best effort: a
* failure (member gone or not continuable) is logged and reported as `false`
* so the caller can decide (mailbox delivery still happened).
*
* Any team sender can route through this helper: the captain is the direct
* parent of every member, and the caller passes the captain's live Agent
* (its own when the captain calls, the registry-resolved one when a member
* sends) — mirroring the Claude Code mailbox model where the writer writes
* the target's inbox and the target picks it up on its own.
* @param ctx - the plugin context (injects `subagents`).
* @param captain - the exact live captain agent (the member's direct parent).
* @param childId - the member's durable child session id.
* @param text - the message content.
* @param signal - caller cancellation, forwarded to the delivery.
* @returns whether the member inbox accepted the message.
*/
async function deliverToMember(ctx, captain, childId, text, signal, mode = "queue") {
	try {
		const content = [{
			type: "text",
			text
		}];
		if (mode === "steer") await steerMemberPrompt(ctx.subagents, captain, brandedSessionId(childId), content, signal, ctx.agents.get(brandedSessionId(childId)));
		else await queueMemberPrompt(ctx.subagents, captain, brandedSessionId(childId), content, signal);
		return true;
	} catch (error) {
		ctx.logger.warn(`metasteer-teams: prompt delivery to member ${childId} failed: ${String(error)}`);
		return false;
	}
}
/**
* Install the missing per-child retirement boundary above Harness rc.6.
*
* Upstream `interrupt()` deliberately preserves continuable sessions and the
* upstream seam exposes no targeted forget/retire method. The durable
* MetasteerTeams index therefore rejects every inbox delivery before it can cold-resume a
* retired member. Catalog rows deliberately remain discoverable: Harness rc.8
* uses the direct-child catalog to authorize historical transcript reads and
* `openSubagent()`, so filtering those rows would make an archived member's
* persisted conversation inaccessible. Exact ids keep unrelated subagents
* untouched while the delivery boundary still prevents further model turns.
*/
function installRetiredMemberGuard(ctx, stateDir) {
	guardSubagentDelivery(ctx, async (parent, childId) => {
		return (await readRetiredMemberIds(join(parent.session.header.cwd ?? process.cwd(), stateDir))).has(childId);
	});
}
/** Bound all descendant creation, including renamed tools and code-runtime calls. */
function installMemberDelegationGuard(ctx, stateDir, maxDepth) {
	let active = true;
	const check = (parent) => {
		if (!active) return;
		let ancestor = parent;
		let depth = 1;
		while (ancestor !== void 0) {
			const descriptor = foldSubagentDescriptor(sessionOwnEvents(ancestor.session));
			if (descriptor?.label?.startsWith(MEMBER_LABEL_PREFIX)) {
				const identity = descriptor.label.slice(16);
				const separator = identity.indexOf(":");
				let team;
				try {
					team = readTeamSync(join(ancestor.session.header.cwd ?? process.cwd(), stateDir), identity.slice(0, separator));
				} catch (error) {
					throw new Error(`MetasteerTeams delegation guard could not read the team state of "${identity.slice(0, separator)}" (its team.json may be corrupt or unreadable): ${String(error)}`);
				}
				const member = team?.members.find((item) => item.id === ancestor.id && item.name === identity.slice(separator + 1));
				if (member === void 0 || member.status === "removed" || member.stopping === true || team?.halted === true) throw new Error("MetasteerTeams member is no longer admitting delegated work");
				if (depth > maxDepth) throw new Error(`MetasteerTeams member delegation limit (${maxDepth}) reached; report to the captain instead of spawning another agent`);
				return;
			}
			const parentId = ancestor.session.header.parentSession;
			ancestor = parentId === void 0 ? void 0 : ctx.agents.get(parentId);
			depth++;
		}
	};
	guardSubagentCreation(ctx, check);
	ctx.effect(() => () => {
		active = false;
	}, "metasteer-teams: delegation guard lifetime");
}
/**
* Snapshot the real driver activity for durable member ids.
*
* The team record is the membership authority, so this path intentionally no
* longer depends on `listChildren()`'s versioned projection shape. Harness
* rc.8 changed those rows to branded `SessionId` values plus residency-only
* `activity`; neither is needed to answer whether the live Agent driver is
* running, idle, or absent/ready.
* @param ctx - the plugin context (injects `agents`).
* @param memberIds - child ids restored from the durable team record.
* @returns child id → live activity.
*/
function memberActivity(ctx, memberIds) {
	const activity = /* @__PURE__ */ new Map();
	for (const id of memberIds) {
		if (id === "") continue;
		const live = ctx.agents.get(brandedSessionId(id));
		activity.set(id, live === void 0 ? "ready" : live.status);
	}
	return activity;
}
//#endregion
//#region src/integrations/metasteer-teams/scheduler.ts
/** Per-dependency output cap in the assignment prompt. */
const DEPENDENCY_OUTPUT_MAX_CHARS = 2e3;
/** Combined dependency-output budget in the assignment prompt. */
const DEPENDENCY_OUTPUTS_TOTAL_MAX_CHARS = 12e3;
function taskProfileSeedId(task) {
	const seed = task.profileSeedId?.trim();
	return seed === void 0 || seed === "" ? void 0 : seed;
}
function teamProfileProtocol(team) {
	return team.profile?.protocol;
}
/**
* Recursively collect `status=completed` ancestors of `taskId` in topological
* order (dependencies before dependents). Cycles stop that branch only.
*/
function collectCompletedDependencyOutputs(tasks, taskId, warn) {
	const byId = new Map(tasks.map((task) => [task.id, task]));
	const visiting = /* @__PURE__ */ new Set();
	const visited = /* @__PURE__ */ new Set();
	const ordered = [];
	const walk = (id) => {
		if (visiting.has(id)) {
			warn?.(`metasteer-teams: dependency cycle involving "${id}" while collecting outputs; stopping this branch`);
			return;
		}
		if (visited.has(id)) return;
		visiting.add(id);
		const task = byId.get(id);
		if (task !== void 0) {
			for (const dependency of task.dependencies) walk(dependency);
			if (id !== taskId) ordered.push(task);
		}
		visiting.delete(id);
		visited.add(id);
	};
	walk(taskId);
	return ordered.filter((task) => task.status === "completed").map((task) => {
		const profileSeedId = taskProfileSeedId(task);
		return {
			id: task.id,
			subject: task.subject,
			...profileSeedId === void 0 ? {} : { profileSeedId },
			...task.output === void 0 ? {} : { output: task.output }
		};
	});
}
/** Format completed-dependency outputs with per-item and total truncation. */
function formatDependencyOutputs(items) {
	if (items.length === 0) return "(none)";
	let selected = items.map((item) => {
		const seed = item.profileSeedId === void 0 ? "" : ` [${item.profileSeedId}]`;
		const raw = item.output === void 0 || item.output === "" ? "(no output recorded)" : item.output;
		const body = raw.length > 2e3 ? `${raw.slice(0, DEPENDENCY_OUTPUT_MAX_CHARS)} [truncated]` : raw;
		return `- ${item.id}${seed} ${item.subject}:\n  ${body}`;
	});
	while (selected.length > 1 && selected.join("\n").length > 12e3) selected = selected.slice(1);
	const last = selected[0];
	if (selected.length === 1 && last !== void 0 && last.length > 12e3) selected = [`${last.slice(0, DEPENDENCY_OUTPUTS_TOTAL_MAX_CHARS)} [truncated]`];
	return selected.join("\n");
}
function stateRootOf$1(workspace, config) {
	return join(workspace, config.stateDir);
}
function teamLockKey$1(stateRoot, teamId) {
	return `team:${stateRoot}:${teamId}`;
}
function liveCaptain(ctx, captainSessionId, supplied) {
	if (supplied !== void 0 && supplied.id === captainSessionId) return supplied;
	return ctx.agents.get(captainSessionId);
}
function liveMember(ctx, member) {
	return ctx.agents.get(member.id);
}
function isMemberAvailable(ctx, member) {
	if (member.stopping === true) return false;
	const live = liveMember(ctx, member);
	return live === void 0 || live.status === "idle";
}
function ownedOpenTask(tasks, memberName) {
	return tasks.find((task) => task.assignee === memberName && (task.status === "claimed" || task.status === "in_progress"));
}
function nextReadyTask(tasks, memberName) {
	const ready = tasks.filter((task) => task.status === "pending" && task.reassigning !== true && unsatisfiedDependencies([...tasks], task.dependencies).length === 0);
	return ready.find((task) => task.assignee === memberName) ?? ready.find((task) => task.assignee === void 0);
}
function assignmentPrompt(ticket, stateDir, teamId, workOrderWarnings = []) {
	const description = ticket.description === void 0 ? "" : `\n\n${ticket.description}`;
	const seed = ticket.profileSeedId === void 0 ? "" : ` [${ticket.profileSeedId}]`;
	const goal = ticket.teamDescription?.trim() || "(not provided)";
	const protocol = ticket.profileProtocol?.trim() || "(none)";
	const executionPrompt = ticket.executionPrompt?.trim();
	const kind = ticket.kind?.trim() || "work";
	const staleWorkOrder = workOrderWarnings.length === 0 ? "" : `\nBefore you edit anything: this auto-generated work order was derived from a workspace that has since changed.\n${workOrderWarnings.map((warning) => `- ${warning}`).join("\n")}\nRe-read the cited files first, locate the code by content anchor rather than by any position, and report a blocker instead of editing a target that no longer exists.\n`;
	const contract = [
		`Kind: ${kind}${ticket.round === void 0 ? "" : ` (round ${ticket.round})`}`,
		ticket.objective === void 0 || ticket.objective === "" ? "" : `Objective: ${ticket.objective}`,
		ticket.inScope === void 0 || ticket.inScope.length === 0 ? "" : `In scope: ${ticket.inScope.join(", ")}`,
		ticket.outOfScope === void 0 || ticket.outOfScope.length === 0 ? "" : `Out of scope: ${ticket.outOfScope.join(", ")}`,
		ticket.acceptance === void 0 || ticket.acceptance.length === 0 ? "" : `Acceptance: ${ticket.acceptance.join("; ")}`,
		ticket.verify === void 0 || ticket.verify.length === 0 ? "" : `Verify: ${ticket.verify.join("; ")}`,
		ticket.reviewedTaskId === void 0 ? "" : `Reviewed task: ${ticket.reviewedTaskId}`,
		ticket.findingSourceTaskIds === void 0 || ticket.findingSourceTaskIds.length === 0 ? "" : `Fixes findings of: ${ticket.findingSourceTaskIds.join(", ")}`
	].filter((line) => line !== "").join("\n");
	const structuredCompletion = [
		"implementation",
		"repair",
		"verification",
		"integration"
	].includes(kind) ? `
Structured completion payload (keep these arrays in contract order):
acceptanceResults: ${JSON.stringify((ticket.acceptance ?? []).map((criterion) => ({
		criterion,
		status: "passed",
		evidence: "<what proved it>"
	})))}
commandsRun: ${JSON.stringify((ticket.verify ?? []).map((command) => ({
		command,
		status: "passed",
		exitCode: 0,
		evidence: "<observed result>"
	})))}
${kind === "implementation" || kind === "repair" ? "changedPaths: list the actual workspace-relative POSIX paths you changed.\n" : ""}` : "";
	return `MetasteerTeams automatic task assignment from the shared task list.

You are executing as configured member "${ticket.memberName}".
Do not start a teammate's assigned task.

Team goal:
${goal}

Profile protocol:
${protocol}
${executionPrompt === void 0 || executionPrompt === "" ? "" : `
Execution guidance:
${executionPrompt}
`}
Completed dependency results:
${formatDependencyOutputs(ticket.dependencyOutputs)}

Task: ${ticket.taskId}${seed} — ${ticket.subject}${description}
${staleWorkOrder}${contract === "" ? "" : `\nContract:\n${contract}\n`}
${structuredCompletion}
Attempt: ${ticket.attempt}
Attempt id: ${ticket.attemptId}

Call metasteer_teams_claim_task for ${ticket.taskId}; it will return this same attempt_id. Include attempt_id=${ticket.attemptId} in every metasteer_teams_update_task call. If it is rejected as stale, stop work because the task was reassigned. claimed cannot jump to completed. Mark in_progress first, then completed or failed. Include attempt_id on every update. Then send_message to captain with source_task_id and source_attempt_id and become idle.
When finishing: use status=completed only when the task's success criteria are satisfied; use status=failed when blocking findings or validation failures mean downstream work must not proceed; include a concise output in either case. Quality kinds must submit structured fields: review/requirements need verdict=pass to complete (needs_revision/reject must fail with findings); implementation/repair/verification/integration need acceptanceResults and commandsRun, while implementation/repair also need in-scope changedPaths. Use status values "passed" or "failed" inside those arrays. After the work and verification finish, call metasteer_teams_update_task immediately; do not wait for captain confirmation and do not continue exploring. Do not approve your own implementation. Mail is not a formal next review. Completed work must not be repeated to attach late evidence: call update_task on the original task with its attempt_id and acceptanceResults/commandsRun/evidence_note; supplements are append-only and cannot change its verdict. Treat the dependency results above as source material. Do not ignore them. Work only this task and only its in-scope paths in this turn.

State policy: ${stateDir}/${teamId}/ is read-only diagnostics; mutate team state only through metasteer_teams_* tools.`;
}
/** Install one scheduler and its member activity observer. */
function installTeamScheduler(ctx, config) {
	const memberQueues = /* @__PURE__ */ new Map();
	const parkedAttempts = /* @__PURE__ */ new Map();
	const memberQueueKey = (stateRoot, teamId, memberName) => `${stateRoot}\u0000${teamId}\u0000${memberName}`;
	const serializeMember = async (key, operation) => {
		const previous = memberQueues.get(key) ?? Promise.resolve();
		let release;
		const gate = new Promise((resolve) => {
			release = resolve;
		});
		const tail = previous.then(() => gate);
		memberQueues.set(key, tail);
		await previous;
		try {
			return await operation();
		} finally {
			release();
			if (memberQueues.get(key) === tail) memberQueues.delete(key);
		}
	};
	const runtime = {
		async kickTeam(workspace, teamId, suppliedCaptain) {
			const team = await readTeam(stateRootOf$1(workspace, config), teamId);
			if (team === void 0 || team.halted === true || team.phase === "staged") return;
			const captain = liveCaptain(ctx, team.captainSessionId, suppliedCaptain);
			if (captain === void 0) return;
			for (const member of team.members) {
				if (member.status === "removed") continue;
				await runtime.kickMember(workspace, teamId, member.name, captain);
			}
		},
		async kickMember(workspace, teamId, memberName, suppliedCaptain) {
			const stateRoot = stateRootOf$1(workspace, config);
			const queueKey = memberQueueKey(stateRoot, teamId, memberName);
			await serializeMember(queueKey, async () => {
				let team = await readTeam(stateRoot, teamId);
				if (team === void 0 || team.halted === true || team.phase === "staged") return;
				const captain = liveCaptain(ctx, team.captainSessionId, suppliedCaptain);
				if (captain === void 0) return;
				let member = team.members.find((candidate) => candidate.name === memberName && candidate.status !== "removed");
				if (member === void 0 || !isMemberAvailable(ctx, member)) return;
				const unread = await withTeamLock(teamLockKey$1(stateRoot, team.id), async () => {
					const fresh = await readTeam(stateRoot, team.id);
					if (fresh === void 0) return [];
					const pending = await readPendingMailbox(stateRoot, fresh.id, member.name);
					await discardMailboxMessages(stateRoot, fresh.id, member.name, pending.filter((message) => !isCurrentMail(fresh, message)).map((message) => message.id));
					const current = pending.filter((message) => isCurrentMail(fresh, message));
					await claimMailboxDelivery(stateRoot, fresh.id, member.name, current.map((message) => message.id));
					return current;
				});
				if (unread.length > 0) {
					const prompt = mailboxPrompt(team.id, member.name, unread);
					const signal = new AbortController().signal;
					if (config.dispatch === void 0 ? await deliverToMember(ctx, captain, member.id, prompt, signal, "steer") : await config.dispatch(captain, team.id, member.name, prompt, signal, "steer")) await withTeamLock(teamLockKey$1(stateRoot, team.id), () => markMailboxDelivered(stateRoot, team.id, member.name, unread.map((message) => message.id)));
					else await withTeamLock(teamLockKey$1(stateRoot, team.id), () => releaseMailboxDelivery(stateRoot, team.id, member.name, unread.map((message) => message.id)));
					return;
				}
				const ticket = await withTeamLock(teamLockKey$1(stateRoot, team.id), async () => {
					const fresh = await readTeam(stateRoot, team.id);
					if (fresh === void 0 || fresh.halted === true || fresh.phase === "staged") return void 0;
					const currentMember = fresh.members.find((candidate) => candidate.name === memberName && candidate.status !== "removed");
					if (currentMember === void 0 || !isMemberAvailable(ctx, currentMember)) return void 0;
					const owned = ownedOpenTask(fresh.tasks, currentMember.name);
					const parkedAttemptId = parkedAttempts.get(currentMember.id);
					const recoverOwned = owned !== void 0 && (owned.attemptId === void 0 || owned.attemptId !== parkedAttemptId);
					const task = recoverOwned ? owned : owned === void 0 ? nextReadyTask(fresh.tasks, currentMember.name) : void 0;
					if (task === void 0) {
						if (currentMember.status !== "idle") {
							currentMember.status = "idle";
							await writeTeam(stateRoot, fresh);
						}
						return;
					}
					const previousAssignee = task.assignee;
					const previousStatus = recoverOwned ? task.status : void 0;
					const previousAttempt = recoverOwned ? task.attempt : void 0;
					const previousAttemptId = recoverOwned ? task.attemptId : void 0;
					const previousResult = recoverOwned ? {
						output: task.output,
						verdict: task.verdict,
						findings: task.findings,
						changedPaths: task.changedPaths,
						acceptanceResults: task.acceptanceResults,
						commandsRun: task.commandsRun
					} : void 0;
					const attemptId = beginTaskAttempt(task, currentMember.name);
					if (isVerdictKind(taskKindOf(task))) {
						const scope = verdictScopePatterns(fresh, task);
						if (scope.length > 0) task.verdictStartSnapshot = snapshotWorkspacePaths(workspace, scope);
					}
					if (recoverOwned) parkedAttempts.set(currentMember.id, attemptId);
					else parkedAttempts.delete(currentMember.id);
					currentMember.status = "working";
					await writeTeam(stateRoot, fresh);
					const profileSeedId = taskProfileSeedId(task);
					const protocol = teamProfileProtocol(fresh);
					return {
						taskId: task.id,
						memberName: currentMember.name,
						memberId: currentMember.id,
						attempt: task.attempt ?? 1,
						attemptId,
						previousAssignee,
						recoveredOwned: recoverOwned,
						...previousResult === void 0 ? {} : { previousResult },
						...previousStatus === void 0 ? {} : { previousStatus },
						...previousAttempt === void 0 ? {} : { previousAttempt },
						...previousAttemptId === void 0 ? {} : { previousAttemptId },
						subject: task.subject,
						description: task.description,
						teamDescription: fresh.description,
						...protocol === void 0 ? {} : { profileProtocol: protocol },
						...profileSeedId === void 0 ? {} : { profileSeedId },
						...fresh.profile?.executionPrompt === void 0 && config.executionPrompt === void 0 ? {} : { executionPrompt: fresh.profile?.executionPrompt ?? config.executionPrompt },
						kind: task.kind ?? "work",
						...task.round === void 0 ? {} : { round: task.round },
						...task.objective === void 0 ? {} : { objective: task.objective },
						...task.inScope === void 0 ? {} : { inScope: task.inScope },
						...task.outOfScope === void 0 ? {} : { outOfScope: task.outOfScope },
						...task.acceptance === void 0 ? {} : { acceptance: task.acceptance },
						...task.verify === void 0 ? {} : { verify: task.verify },
						...task.reviewedTaskId === void 0 ? {} : { reviewedTaskId: task.reviewedTaskId },
						...task.findingSourceTaskIds === void 0 ? {} : { findingSourceTaskIds: task.findingSourceTaskIds },
						dependencyOutputs: collectCompletedDependencyOutputs(fresh.tasks, task.id, (message) => ctx.logger.warn(message))
					};
				});
				if (ticket === void 0) return;
				const taskForWarning = team.tasks.find((item) => item.id === ticket.taskId);
				const workOrderStale = taskForWarning?.contractSnapshot === void 0 ? [] : contractStaleness(taskForWarning, digestWorkspacePaths(workspace, taskForWarning.contractSnapshot.artifacts.map((artifact) => artifact.path)));
				const prompt = assignmentPrompt(ticket, config.stateDir, team.id, workOrderStale);
				const signal = new AbortController().signal;
				if (config.dispatch === void 0 ? await deliverToMember(ctx, captain, ticket.memberId, prompt, signal) : await config.dispatch(captain, team.id, ticket.memberName, prompt, signal, "queue", ticket.attemptId)) return;
				await withTeamLock(teamLockKey$1(stateRoot, team.id), async () => {
					const fresh = await readTeam(stateRoot, team.id);
					if (fresh === void 0) return;
					const task = fresh.tasks.find((candidate) => candidate.id === ticket.taskId);
					if (task?.attemptId !== ticket.attemptId) return;
					if (ticket.recoveredOwned && ticket.previousStatus !== void 0 && ticket.previousAttemptId !== void 0) {
						task.status = ticket.previousStatus;
						task.assignee = ticket.previousAssignee;
						task.attempt = ticket.previousAttempt;
						task.attemptId = ticket.previousAttemptId;
						Object.assign(task, ticket.previousResult);
						parkedAttempts.set(ticket.memberId, ticket.previousAttemptId);
					} else {
						task.status = "pending";
						task.assignee = ticket.previousAssignee;
						task.attemptId = void 0;
						parkedAttempts.delete(ticket.memberId);
					}
					task.handoffId = void 0;
					task.reassigning = false;
					task.updatedAt = Date.now();
					const currentMember = fresh.members.find((candidate) => candidate.name === ticket.memberName);
					if (currentMember !== void 0 && currentMember.status !== "removed") currentMember.status = "idle";
					await writeTeam(stateRoot, fresh);
				});
			});
		}
	};
	const syncMemberStatus = async (agent, status) => {
		const workspace = agent.session.header.cwd ?? process.cwd();
		const stateRoot = stateRootOf$1(workspace, config);
		const located = await findTeamByParticipant(stateRoot, agent.id);
		if (located === void 0) {
			parkedAttempts.delete(agent.id);
			return;
		}
		if (located.captainSessionId === agent.id) {
			if (status === "running") return;
			let requeued = false;
			await withTeamLock(teamLockKey$1(stateRoot, located.id), async () => {
				const fresh = await readTeam(stateRoot, located.id);
				if (fresh === void 0 || fresh.captainSessionId !== agent.id) return;
				for (const task of fresh.tasks) {
					if (task.assignee !== "captain" || task.status === "completed" || task.status === "failed" || task.status === "cancelled") continue;
					invalidateTaskAttempt(task);
					task.reassigning = false;
					requeued = true;
				}
				if (requeued) await writeTeam(stateRoot, fresh);
			});
			if (requeued) await runtime.kickTeam(workspace, located.id, agent);
			return;
		}
		const member = located.members.find((candidate) => candidate.id === agent.id && candidate.status !== "removed");
		if (member === void 0) {
			parkedAttempts.delete(agent.id);
			return;
		}
		await withTeamLock(teamLockKey$1(stateRoot, located.id), async () => {
			const fresh = await readTeam(stateRoot, located.id);
			const current = fresh?.members.find((candidate) => candidate.id === agent.id && candidate.status !== "removed");
			if (fresh === void 0 || current === void 0) return;
			const next = status === "running" ? "working" : "idle";
			if (next === "idle") {
				const owned = ownedOpenTask(fresh.tasks, current.name);
				if (owned?.attemptId === void 0) parkedAttempts.delete(agent.id);
				else parkedAttempts.set(agent.id, owned.attemptId);
			} else parkedAttempts.delete(agent.id);
			if (current.status === next) return;
			current.status = next;
			await writeTeam(stateRoot, fresh);
		});
		if (status === "idle") await runtime.kickMember(workspace, located.id, member.name);
	};
	ctx.on("agent/status", ({ agent, status }) => {
		syncMemberStatus(agent, status).catch((error) => {
			ctx.logger.warn(`metasteer-teams: member status scheduling failed for ${agent.id}: ${String(error)}`);
		});
	});
	return runtime;
}
const PROFILE_KEYS = [
	"description",
	"protocol",
	"executionPrompt",
	"fallback",
	"members",
	"tasks",
	"taskPlanning",
	"reviewPolicy"
];
const REVIEW_POLICY_KEYS = [
	"requirementsMinRounds",
	"requirementsMaxRounds",
	"codeMaxRounds",
	"maxRepairAttempts",
	"requiredReviewers"
];
const MEMBER_KEYS = [
	"name",
	"role",
	"provider",
	"model",
	"reasoning_effort",
	"executionPrompt",
	"fallback",
	"tool_policy"
];
const FALLBACK_KEYS = ["provider", "model"];
const TASK_KEYS = [
	"id",
	"subject",
	"description",
	"assignee",
	"dependencies"
];
/**
* Trim every profile key once, reject empty / colliding keys, and reject
* more than {@link MAX_TEAM_PROFILES} entries. Does not validate profile
* bodies — that belongs to {@link resolveTeamProfile}.
*/
function listConfiguredProfiles(profiles) {
	const record = asProfilesRecord(profiles);
	const keys = Object.keys(record);
	if (keys.length > 16) throw new Error(`too many MetasteerTeams profiles (${keys.length}); the limit is 16`);
	const seen = /* @__PURE__ */ new Map();
	const listed = [];
	for (const rawKey of keys) {
		const name = rawKey.trim();
		if (name === "") throw new Error("configured MetasteerTeams profiles include an empty key");
		if (seen.get(name) !== void 0) throw new Error(`configured MetasteerTeams profiles have duplicate key "${name}"`);
		seen.set(name, rawKey);
		listed.push({
			name,
			config: record[rawKey]
		});
	}
	return listed;
}
/**
* Render the usage-prompt listing. One line per profile: name, member count,
* task count, protocol excerpt (at most 240 characters). Returns `''` when
* nothing is configured so callers can omit the capability entirely.
*/
function formatProfilesForPrompt(profiles) {
	const listed = listConfiguredProfiles(profiles);
	if (listed.length === 0) return "";
	return ["Configured team profiles (pass profile= to metasteer_teams_create):", ...listed.map((entry) => formatProfileListingLine(entry))].join("\n");
}
/**
* Walk `rawInput` from the front and eat standalone profile flags. Only
* `--profile <name>`, `--profile=<name>`, and `profile=<name>` count; the
* first ordinary token stops the scan so a mid-sentence `profile=` stays in
* the goal. A leading ordinary token is never treated as a profile name.
*
* `--profile "name"` strips one matching pair of quotes. Repeat flags and a
* `--profile` with no name throw.
*/
function parseProfileInvocation(rawInput) {
	const tokens = tokenize(rawInput);
	let index = 0;
	let profile;
	while (index < tokens.length) {
		const token = tokens[index];
		if (token === void 0) break;
		const parsed = parseLeadingProfileFlag(token, tokens[index + 1]);
		if (parsed === void 0) break;
		if (profile !== void 0) throw new Error("duplicate MetasteerTeams profile flag");
		profile = parsed.name;
		index += parsed.consumed;
	}
	const goal = tokens.slice(index).join(" ");
	return profile === void 0 ? { goal } : {
		goal,
		profile
	};
}
/**
* Normalize and pre-validate one named profile. Failures throw before any
* caller should create a directory or spawn members.
*/
function resolveTeamProfile(profiles, profileName, maxMembers) {
	const listed = listConfiguredProfiles(profiles);
	const name = profileName.trim();
	if (name === "") throw new Error("MetasteerTeams profile name must be a non-empty string");
	const match = listed.find((entry) => entry.name === name);
	if (match === void 0) {
		const available = listed.map((entry) => entry.name);
		const shown = available.length === 0 ? "(none)" : available.join(", ");
		throw new Error(`unknown MetasteerTeams profile "${name}" — configured profiles: ${shown}`);
	}
	return normalizeListedProfile(match, maxMembers);
}
function formatProfileListingLine(entry) {
	const memberCount = Array.isArray(entry.config.members) ? entry.config.members.length : 0;
	const graph = resolveProfileTaskPlanning(entry.config) === "captain" ? "captain planning" : countLabel(Array.isArray(entry.config.tasks) ? entry.config.tasks.length : 0, "task");
	const counts = `(${countLabel(memberCount, "member")}, ${graph})`;
	const summary = protocolSummary(entry.config.protocol) ?? protocolSummary(entry.config.description);
	return summary === void 0 ? `- ${entry.name} ${counts}` : `- ${entry.name} ${counts}: ${summary}`;
}
/** Public lookup used by activation text and status rendering. */
function resolveProfileTaskPlanning(config) {
	return config?.taskPlanning === "captain" ? "captain" : "seed";
}
function countLabel(count, noun) {
	return `${count} ${noun}${count === 1 ? "" : "s"}`;
}
function protocolSummary(protocol) {
	if (typeof protocol !== "string") return void 0;
	const collapsed = protocol.trim().replace(/\s+/gu, " ");
	if (collapsed === "") return void 0;
	return collapsed.length <= 240 ? collapsed : collapsed.slice(0, 240);
}
function tokenize(rawInput) {
	const trimmed = rawInput.trim();
	if (trimmed === "") return [];
	return trimmed.split(/\s+/u);
}
function parseLeadingProfileFlag(token, nextToken) {
	if (token === "--profile") {
		if (nextToken === void 0) throw new Error("--profile flag is missing a profile name");
		return {
			name: readProfileToken(nextToken),
			consumed: 2
		};
	}
	if (token.startsWith("--profile=")) return {
		name: readProfileToken(token.slice(10)),
		consumed: 1
	};
	if (token.startsWith("profile=")) return {
		name: readProfileToken(token.slice(8)),
		consumed: 1
	};
}
function readProfileToken(raw) {
	const name = stripOneQuotePair(raw).trim();
	if (name === "") throw new Error("--profile flag is missing a profile name");
	return name;
}
/** Strip a single matching pair of `"` or `'` quotes; leave unmatched quotes alone. */
function stripOneQuotePair(value) {
	if (value.length < 2) return value;
	const first = value.at(0);
	const last = value.at(-1);
	if (first === "\"" && last === "\"" || first === "'" && last === "'") return value.slice(1, -1);
	return value;
}
function normalizeListedProfile(listed, maxMembers) {
	const path = `profiles.${listed.name}`;
	const raw = asRecord(listed.config, path);
	assertAllowedKeys(raw, PROFILE_KEYS, path);
	const description = optionalNonEmptyString(raw["description"], `${path}.description`);
	const protocol = optionalNonEmptyString(raw["protocol"], `${path}.protocol`);
	const executionPrompt = optionalNonEmptyString(raw["executionPrompt"], `${path}.executionPrompt`);
	const fallback = normalizeFallback(raw["fallback"], `${path}.fallback`);
	const taskPlanning = normalizeTaskPlanning(raw["taskPlanning"], `${path}.taskPlanning`);
	const reviewPolicy = normalizeReviewPolicy(raw["reviewPolicy"], `${path}.reviewPolicy`);
	const membersRaw = raw["members"];
	if (!Array.isArray(membersRaw) || membersRaw.length === 0) throw new Error(`MetasteerTeams profile "${listed.name}" has no members`);
	if (membersRaw.length > maxMembers) throw new Error(`profile "${listed.name}" has ${membersRaw.length} members but maxMembers is ${maxMembers}`);
	const members = [];
	const memberByName = /* @__PURE__ */ new Map();
	const memberByKey = /* @__PURE__ */ new Map();
	for (let index = 0; index < membersRaw.length; index += 1) {
		const member = normalizeMember(membersRaw[index], `${path}.members[${index}]`, listed.name);
		const key = sanitizeKey(member.name);
		const colliding = memberByKey.get(key);
		if (colliding !== void 0) throw new Error(`profile members "${colliding.name}" and "${member.name}" collapse to the same name`);
		memberByName.set(member.name, member);
		memberByKey.set(key, member);
		members.push(member);
	}
	const tasksRaw = raw["tasks"];
	if (tasksRaw === void 0) return omitUndefined({
		name: listed.name,
		description,
		protocol,
		executionPrompt,
		fallback,
		taskPlanning,
		reviewPolicy,
		members,
		tasks: []
	});
	if (!Array.isArray(tasksRaw)) throw new Error(`profiles.${listed.name}.tasks must be an array`);
	if (tasksRaw.length > 32) throw new Error(`profile "${listed.name}" has ${tasksRaw.length} tasks but the limit is 32`);
	const requireAssignee = tasksRaw.length > 0;
	const draftTasks = [];
	const taskById = /* @__PURE__ */ new Map();
	const taskByKey = /* @__PURE__ */ new Map();
	for (let index = 0; index < tasksRaw.length; index += 1) {
		const task = normalizeTask(tasksRaw[index], `${path}.tasks[${index}]`, listed.name, index, memberByName, memberByKey, requireAssignee);
		if (taskById.get(task.id) !== void 0) throw new Error(`profile "${listed.name}" has duplicate task id "${task.id}"`);
		const key = sanitizeKey(task.id);
		const collidingKey = taskByKey.get(key);
		if (collidingKey !== void 0) throw new Error(`profile tasks "${collidingKey.id}" and "${task.id}" collapse to the same id`);
		taskById.set(task.id, task);
		taskByKey.set(key, task);
		draftTasks.push(task);
	}
	const tasks = topoSortTasks(draftTasks, listed.name);
	return omitUndefined({
		name: listed.name,
		description,
		protocol,
		executionPrompt,
		fallback,
		taskPlanning,
		reviewPolicy,
		members,
		tasks: taskPlanning === "captain" ? [] : tasks
	});
}
function normalizeTaskPlanning(value, path) {
	if (value === void 0) return "seed";
	if (value === "captain" || value === "seed") return value;
	throw new Error(`${path} must be "captain" or "seed"`);
}
function normalizeReviewPolicy(value, path) {
	if (value === void 0) return void 0;
	const raw = asRecord(value, path);
	assertAllowedKeys(raw, REVIEW_POLICY_KEYS, path);
	const requirementsMinRounds = optionalPositiveInt(raw["requirementsMinRounds"], `${path}.requirementsMinRounds`);
	const requirementsMaxRounds = optionalPositiveInt(raw["requirementsMaxRounds"], `${path}.requirementsMaxRounds`);
	const codeMaxRounds = optionalPositiveInt(raw["codeMaxRounds"], `${path}.codeMaxRounds`);
	const maxRepairAttempts = optionalPositiveInt(raw["maxRepairAttempts"], `${path}.maxRepairAttempts`);
	if (requirementsMinRounds !== void 0 && requirementsMaxRounds !== void 0 && requirementsMinRounds > requirementsMaxRounds) throw new Error(`${path}.requirementsMinRounds must be <= requirementsMaxRounds`);
	let requiredReviewers;
	if (raw["requiredReviewers"] !== void 0) {
		if (!Array.isArray(raw["requiredReviewers"])) throw new Error(`${path}.requiredReviewers must be an array of strings`);
		requiredReviewers = raw["requiredReviewers"].map((item, index) => {
			if (typeof item !== "string" || item.trim() === "") throw new Error(`${path}.requiredReviewers[${index}] must be a non-empty string`);
			return item.trim();
		});
	}
	return omitUndefined({
		requirementsMinRounds,
		requirementsMaxRounds,
		codeMaxRounds,
		maxRepairAttempts,
		requiredReviewers
	});
}
function optionalPositiveInt(value, path) {
	if (value === void 0) return void 0;
	if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${path} must be a positive integer`);
	return value;
}
function normalizeMember(value, path, profileName) {
	const raw = asRecord(value, path);
	assertAllowedKeys(raw, MEMBER_KEYS, path);
	const name = requiredNonEmptyString(raw["name"], `${path}.name`, `profile "${profileName}" has a member with an empty name`);
	if (isCaptainName(name)) throw new Error(`member name "${name}" is reserved for the captain`);
	const role = optionalNonEmptyString(raw["role"], `${path}.role`);
	const provider = optionalNonEmptyString(raw["provider"], `${path}.provider`);
	const model = optionalNonEmptyString(raw["model"], `${path}.model`);
	const reasoningEffort = optionalNonEmptyString(raw["reasoning_effort"], `${path}.reasoning_effort`);
	const executionPrompt = optionalNonEmptyString(raw["executionPrompt"], `${path}.executionPrompt`);
	const fallback = normalizeFallback(raw["fallback"], `${path}.fallback`);
	const toolPolicy = optionalNonEmptyString(raw["tool_policy"], `${path}.tool_policy`);
	if (provider !== void 0 && model === void 0) throw new Error(`profile member "${name}" sets provider without model`);
	return omitUndefined({
		name,
		role,
		provider,
		model,
		reasoningEffort,
		executionPrompt,
		fallback,
		toolPolicy
	});
}
function normalizeFallback(value, path) {
	if (value === void 0) return void 0;
	const raw = asRecord(value, path);
	assertAllowedKeys(raw, FALLBACK_KEYS, path);
	return {
		provider: requiredNonEmptyString(raw["provider"], `${path}.provider`, `${path}.provider must not be empty`),
		model: requiredNonEmptyString(raw["model"], `${path}.model`, `${path}.model must not be empty`)
	};
}
function normalizeTask(value, path, profileName, sourceIndex, memberByName, memberByKey, requireAssignee) {
	const raw = asRecord(value, path);
	assertAllowedKeys(raw, TASK_KEYS, path);
	const id = requiredNonEmptyString(raw["id"], `${path}.id`, `profile "${profileName}" has a task with an empty id`);
	const subject = requiredNonEmptyString(raw["subject"], `${path}.subject`, `profile task "${id}" is missing a subject`);
	const description = optionalNonEmptyString(raw["description"], `${path}.description`);
	const dependencies = normalizeDependencies(raw["dependencies"], `${path}.dependencies`, id);
	return omitUndefined({
		id,
		subject,
		description,
		assignee: resolveTaskAssignee(raw["assignee"], `${path}.assignee`, id, requireAssignee, memberByName, memberByKey),
		dependencies,
		sourceIndex
	});
}
function normalizeDependencies(value, path, taskId) {
	if (value === void 0) return [];
	if (!Array.isArray(value)) throw new Error(`${path} must be an array of task ids`);
	const dependencies = [];
	const seen = /* @__PURE__ */ new Set();
	for (let index = 0; index < value.length; index += 1) {
		const item = value[index];
		if (typeof item !== "string") throw new Error(`${path}[${index}] must be a string`);
		const dependency = item.trim();
		if (dependency === "") throw new Error(`${path}[${index}] must not be empty`);
		if (dependency === taskId) throw new Error(`profile task "${taskId}" cannot depend on itself`);
		if (seen.has(dependency)) continue;
		seen.add(dependency);
		dependencies.push(dependency);
	}
	return dependencies;
}
function resolveTaskAssignee(value, path, taskId, required, memberByName, memberByKey) {
	if (value === void 0) {
		if (required) throw new Error(`profile task "${taskId}" is missing an assignee`);
		return;
	}
	if (typeof value !== "string") throw new Error(`${path} must be a string`);
	const trimmed = value.trim();
	if (trimmed === "") throw new Error(`profile task "${taskId}" is missing an assignee`);
	if (isCaptainName(trimmed)) throw new Error(`profile task "${taskId}" cannot assign work to the captain`);
	const exact = memberByName.get(trimmed);
	if (exact !== void 0) return exact.name;
	const fuzzy = memberByKey.get(sanitizeKey(trimmed));
	if (fuzzy !== void 0) return fuzzy.name;
	throw new Error(`profile task "${taskId}" assignee "${trimmed}" is not a profile member`);
}
function topoSortTasks(tasks, profileName) {
	const byId = new Map(tasks.map((task) => [task.id, task]));
	for (const task of tasks) for (const dependency of task.dependencies) if (!byId.has(dependency)) throw new Error(`profile task "${task.id}" depends on unknown task "${dependency}"`);
	const indegree = /* @__PURE__ */ new Map();
	const outgoing = /* @__PURE__ */ new Map();
	for (const task of tasks) {
		indegree.set(task.id, 0);
		outgoing.set(task.id, []);
	}
	for (const task of tasks) for (const dependency of task.dependencies) {
		indegree.set(task.id, (indegree.get(task.id) ?? 0) + 1);
		outgoing.get(dependency)?.push(task.id);
	}
	const ready = tasks.filter((task) => (indegree.get(task.id) ?? 0) === 0).sort((left, right) => left.sourceIndex - right.sourceIndex);
	const ordered = [];
	while (ready.length > 0) {
		const next = ready.shift();
		if (next === void 0) break;
		ordered.push(next);
		for (const childId of outgoing.get(next.id) ?? []) {
			const remaining = (indegree.get(childId) ?? 0) - 1;
			indegree.set(childId, remaining);
			if (remaining === 0) {
				const child = byId.get(childId);
				if (child === void 0) continue;
				ready.push(child);
				ready.sort((left, right) => left.sourceIndex - right.sourceIndex);
			}
		}
	}
	if (ordered.length !== tasks.length) {
		const cyclic = tasks.filter((task) => !ordered.some((done) => done.id === task.id)).map((task) => task.id);
		throw new Error(formatCycleError(profileName, cyclic));
	}
	return ordered;
}
function formatCycleError(_profileName, cyclic) {
	const first = cyclic[0] ?? "unknown";
	const second = cyclic[1];
	if (cyclic.length === 1 || second === void 0) return `profile task "${first}" forms a dependency cycle`;
	if (cyclic.length === 2) return `profile task "${first}" and "${second}" form a dependency cycle`;
	return `profile tasks ${cyclic.slice(0, -1).map((id) => `"${id}"`).join(", ")}, and "${cyclic[cyclic.length - 1] ?? first}" form a dependency cycle`;
}
function isCaptainName(name) {
	return name.trim().toLowerCase() === "captain" || sanitizeKey(name) === "captain";
}
function asProfilesRecord(profiles) {
	if (profiles === void 0 || profiles === null) return {};
	if (typeof profiles !== "object" || Array.isArray(profiles)) throw new Error("MetasteerTeams profiles must be an object map of named templates");
	return profiles;
}
function asRecord(value, path) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${path} must be an object`);
	return value;
}
function assertAllowedKeys(value, allowed, path) {
	const allow = new Set(allowed);
	for (const key of Object.keys(value)) {
		if (allow.has(key)) continue;
		const suggestion = suggestField(key, allowed);
		const hint = suggestion === void 0 ? "" : `; did you mean ${suggestion}?`;
		throw new Error(`${path}.${key} is unknown${hint}`);
	}
}
function suggestField(unknown, allowed) {
	const lower = unknown.toLowerCase();
	const exact = allowed.find((candidate) => candidate.toLowerCase() === lower);
	if (exact !== void 0) return exact;
	let best;
	let bestDistance = Infinity;
	for (const candidate of allowed) {
		const distance = levenshtein(lower, candidate.toLowerCase());
		if (distance < bestDistance) {
			bestDistance = distance;
			best = candidate;
		}
	}
	if (best !== void 0 && bestDistance <= 2) return best;
}
function levenshtein(left, right) {
	const rows = left.length + 1;
	const cols = right.length + 1;
	const grid = [];
	for (let row = 0; row < rows; row += 1) {
		const line = [];
		for (let col = 0; col < cols; col += 1) if (row === 0) line.push(col);
		else if (col === 0) line.push(row);
		else line.push(0);
		grid.push(line);
	}
	for (let row = 1; row < rows; row += 1) for (let col = 1; col < cols; col += 1) {
		const cost = left[row - 1] === right[col - 1] ? 0 : 1;
		const del = (grid[row - 1]?.[col] ?? 0) + 1;
		const ins = (grid[row]?.[col - 1] ?? 0) + 1;
		const sub = (grid[row - 1]?.[col - 1] ?? 0) + cost;
		const cell = grid[row];
		if (cell !== void 0) cell[col] = Math.min(del, ins, sub);
	}
	return grid[left.length]?.[right.length] ?? 0;
}
function requiredNonEmptyString(value, path, emptyMessage) {
	if (value === void 0 || typeof value !== "string") throw new Error(`${path} must be a string`);
	const trimmed = value.trim();
	if (trimmed === "") throw new Error(emptyMessage);
	return trimmed;
}
function optionalNonEmptyString(value, path) {
	if (value === void 0) return void 0;
	if (typeof value !== "string") throw new Error(`${path} must be a string`);
	const trimmed = value.trim();
	if (trimmed === "") throw new Error(`${path} must not be empty`);
	return trimmed;
}
function omitUndefined(value) {
	for (const key of Object.keys(value)) if (value[key] === void 0) delete value[key];
	return value;
}
//#endregion
//#region src/integrations/metasteer-teams/tools.ts
/** The caller agent, or a loud failure for non-agent callers. */
function requireCaptain(exec) {
	if (!exec.agent) throw new Error("metasteer_teams tools require a calling agent (exec.agent was undefined)");
	return exec.agent;
}
/** The captain's workspace directory (team state root parent). */
function workspaceOf(agent) {
	return agent.session.header.cwd ?? process.cwd();
}
/** Resolved absolute state root. */
function stateRootOf(workspace, config) {
	return join(workspace, config.stateDir);
}
/** Process-local lock key scoped by workspace state root and team id. */
function teamLockKey(stateRoot, teamId) {
	return `team:${stateRoot}:${teamId}`;
}
/**
* Bind a closing verdict to the revision it judged, using the snapshot taken
* when its attempt started (if any) to notice that the workspace changed while
* the gate was being formed. A verdict that ran over a moving workspace binds
* the drift explicitly instead of claiming the current bytes.
*/
function bindClosingVerdict(workspace, team, task) {
	if (task.status !== "completed") return;
	const kind = taskKindOf(task);
	if (kind !== "review" && kind !== "requirements" && kind !== "verification") return;
	if ((kind === "review" || kind === "requirements") && task.verdict !== "pass") return;
	const scope = verdictScopePatterns(team, task);
	if (scope.length === 0) return;
	const read = readArtifactScope(workspace, scope);
	const duringDrift = task.verdictStartSnapshot === void 0 ? [] : artifactDrift(task.verdictStartSnapshot.artifacts, read.artifacts);
	const bound = bindReviewToRevision(team, task, {
		artifacts: read.artifacts,
		gaps: read.gaps,
		scope,
		duringDrift
	});
	task.reviewedTaskId = bound.reviewedTaskId;
	task.reviewedAttempt = bound.reviewedAttempt;
	task.reviewedArtifacts = bound.reviewedArtifacts;
	task.reviewedGaps = bound.reviewedGaps;
	task.reviewedScope = bound.reviewedScope;
	task.reviewedDuringDrift = bound.reviewedDuringDrift;
	task.verdictStartSnapshot = void 0;
}
/** Process-local lock key enforcing one active team per captain session. */
function captainLockKey(stateRoot, captainId) {
	return `captain:${stateRoot}:${captainId}`;
}
/** The team this captain currently leads, or a loud failure. */
async function requireCaptainTeam(ctx, workspace, config, captain) {
	const team = await findTeamByCaptain(stateRootOf(workspace, config), captain.id, await leadIdentityOfAsync(ctx, captain.session));
	if (team === void 0) throw new Error(`you are not leading any team yet — call metasteer_teams_create first${forkLineageNote(captain.session)}`);
	return team;
}
/** The team this captain or active member currently participates in. */
async function requireParticipantTeam(ctx, workspace, config, caller) {
	const team = await findTeamByParticipant(stateRootOf(workspace, config), caller.id, await leadIdentityOfAsync(ctx, caller.session));
	if (team === void 0) throw new Error(`you do not lead or belong to any active team yet${forkLineageNote(caller.session)}`);
	return team;
}
/** Re-derive a caller's role from fresh state while holding the team lock. */
async function participantIdentityOf(ctx, team, agentId) {
	if (await sessionLeadsTeamAsync(ctx, team, agentId)) return {
		kind: "captain",
		name: CAPTAIN_KEY
	};
	const member = team.members.find((candidate) => candidate.id === agentId && candidate.status !== "removed");
	return member === void 0 ? void 0 : {
		kind: "member",
		name: member.name
	};
}
/** Fresh state for a team that still exists; never falls back to stale lookup data. */
async function requireFreshTeam(stateRoot, teamId) {
	const fresh = await readTeam(stateRoot, teamId);
	if (fresh === void 0) throw new Error(`team "${teamId}" is no longer active`);
	return fresh;
}
/** Fresh state with captain authorization rechecked inside the lock. */
async function requireFreshCaptainTeam(ctx, stateRoot, teamId, captainId) {
	const fresh = await requireFreshTeam(stateRoot, teamId);
	if (!await sessionLeadsTeamAsync(ctx, fresh, captainId)) throw new Error(`only the captain of team "${fresh.name}" (session ${fresh.captainSessionId}) or one of its fork descendants may perform this operation`);
	return fresh;
}
/** Fresh state and caller identity rechecked inside the lock. */
async function requireFreshParticipant(ctx, stateRoot, teamId, callerId) {
	const fresh = await requireFreshTeam(stateRoot, teamId);
	const identity = await participantIdentityOf(ctx, fresh, callerId);
	if (identity === void 0) throw new Error(`you are no longer an active participant in team "${fresh.name}"`);
	return {
		team: fresh,
		identity
	};
}
/** Look up one live (non-removed) member by display name. */
function requireMember(team, name) {
	const member = team.members.find((candidate) => candidate.name === name && candidate.status !== "removed");
	if (member === void 0) throw new Error(`no active member named "${name}" in team "${team.name}"`);
	return member;
}
/** Look up one task by id. */
function requireTask(team, taskId) {
	const task = team.tasks.find((candidate) => candidate.id === taskId);
	if (task === void 0) throw new Error(`no task "${taskId}" in team "${team.name}" — use metasteer_teams_status to list tasks`);
	return task;
}
function requireStagedTeam(team) {
	if (team.phase !== "staged") throw new Error(`team "${team.name}" is already running; its plan can no longer be edited`);
	if (team.halted === true) throw new Error(`team "${team.name}" is halted, not awaiting plan approval`);
}
function trimmedOptional(value) {
	const trimmed = value?.trim();
	return trimmed === void 0 || trimmed === "" ? void 0 : trimmed;
}
/** Whether one materialized plan member carries no roster content at all. */
function isEmptyPlanMember(member) {
	if (member === void 0 || member === null) return true;
	if (typeof member !== "object") return typeof member === "string" && member.trim() === "";
	return Object.values(member).every((value) => value === void 0 || value === null || typeof value === "string" && value.trim() === "");
}
/**
* Some model gateways materialize optional object parameters instead of
* omitting them: a call that only passed `profile` arrives carrying
* `plan: { members: [], tasks: [] }`, or one placeholder member whose every
* field is blank (issue #234). Such a plan carries no roster, so it must count
* as an omitted plan — the same invariant issue #99 established for a blank
* `profile` string (a materialized blank equals "not provided").
* @param plan - the materialized inline plan argument.
* @returns whether the plan carries no member content and no task at all.
*/
function isEmptyInlinePlan(plan) {
	const members = plan.members;
	const tasks = plan.tasks;
	const emptyMembers = !Array.isArray(members) || members.length === 0 || members.every((member) => isEmptyPlanMember(member));
	const emptyTasks = !Array.isArray(tasks) || tasks.length === 0;
	return emptyMembers && emptyTasks;
}
/**
* Resolve one member's selected tool policy into the persisted policy id and
* the immutable effective filter (#59).
*
* An unknown id fails here — before the member is written and before any child
* is created — so a typo can never persist a half-configured member or leave a
* resumable orphan behind. A member without a policy resolves to `{}`: the
* previous behavior and record shape stay untouched.
* @param config - resolved plugin config (declared policies + depth cap).
* @param captain - the live captain, whose registry view names the host tools.
* @param policyId - the selected policy id, or undefined for no policy.
* @returns the member fields to persist (`toolPolicy` + `toolFilter`), or `{}`.
*/
function memberToolSelection(config, captain, policyId) {
	if (policyId === void 0) return {};
	return {
		toolPolicy: policyId,
		toolFilter: resolveMemberToolFilter(requireToolPolicy(config.toolPolicies, policyId), {
			maxDepth: config.memberMaxDepth,
			knownTools: restrictableToolNames(captain)
		})
	};
}
/**
* Deny names the lenient spawn retry may drop for one member.
*
* A member without a policy keeps the built-in #163/#164 recovery path. A
* policy member may only relax built-in entries the owner did not declare
* itself (`memberSpawnRelaxableDeny`), and a selected policy id this
* deployment no longer declares relaxes nothing: the member then fails loud
* instead of spawning under a different filter.
* @param config - resolved plugin config.
* @param member - the member being spawned.
* @returns the relaxable deny names, or undefined for the legacy default.
*/
function memberRelaxableDeny(config, member) {
	if (member.toolPolicy === void 0) return void 0;
	return memberSpawnRelaxableDeny(optionalToolPolicy(config.toolPolicies, member.toolPolicy), true);
}
/** Validate references and cycles before a staged graph can be saved or run. */
function validateStagedGraph(team, requireRunnable) {
	const members = team.members.filter((member) => member.status !== "removed");
	if (requireRunnable && members.length === 0) throw new Error("add at least one member before approving the plan");
	if (requireRunnable && team.tasks.length === 0) throw new Error("add at least one task before approving the plan");
	const memberNames = new Set(members.map((member) => member.name));
	const taskIds = new Set(team.tasks.map((task) => task.id));
	for (const task of team.tasks) {
		if (task.subject.trim() === "") throw new Error(`task "${task.id}" must have a subject`);
		if (task.assignee !== void 0 && task.assignee !== "captain" && !memberNames.has(task.assignee)) throw new Error(`task "${task.id}" assignee "${task.assignee}" is not an active member`);
		for (const dependency of task.dependencies) {
			if (dependency === task.id) throw new Error(`task "${task.id}" cannot depend on itself`);
			if (!taskIds.has(dependency)) throw new Error(`task "${task.id}" depends on unknown task "${dependency}"`);
		}
	}
	const visiting = /* @__PURE__ */ new Set();
	const visited = /* @__PURE__ */ new Set();
	const byId = new Map(team.tasks.map((task) => [task.id, task]));
	const visit = (taskId) => {
		if (visiting.has(taskId)) throw new Error(`task dependency graph contains a cycle at "${taskId}"`);
		if (visited.has(taskId)) return;
		visiting.add(taskId);
		for (const dependency of byId.get(taskId)?.dependencies ?? []) visit(dependency);
		visiting.delete(taskId);
		visited.add(taskId);
	};
	for (const task of team.tasks) visit(task.id);
}
function memberOpenTask(team, memberName, exceptTaskId) {
	return team.tasks.find((task) => task.id !== exceptTaskId && task.assignee === memberName && (task.status === "claimed" || task.status === "in_progress"));
}
function taskDetails(team, task) {
	return [
		task.subject,
		task.description ?? "",
		`Kind: ${task.kind ?? "work"}`,
		`Objective: ${task.objective ?? ""}`,
		`In scope: ${(task.inScope ?? []).join(", ")}; Out of scope: ${(task.outOfScope ?? []).join(", ")}`,
		`Acceptance: ${(task.acceptance ?? []).join("; ")}`,
		`Verify: ${(task.verify ?? []).join("; ")}`,
		`Dependency results:\n${formatDependencyOutputs(collectCompletedDependencyOutputs(team.tasks, task.id))}`
	].join("\n");
}
/** Captain work is immediate, not a durable scheduler lane: allow one unfinished takeover at a time. */
function captainOpenTask(team, exceptTaskId) {
	return team.tasks.find((task) => task.id !== exceptTaskId && task.assignee === "captain" && !TERMINAL_TASK_STATUSES.includes(task.status));
}
/** Stop every currently-resident member activation for one halted team.
*
* Interrupt requests only cancel the member's current model turn and retain its
* activation. Draining the selected direct children is the stronger lifecycle
* boundary: it waits for the activation handles to release, so a child cannot
* keep executing after the captain-chat Stop control has reported success.
*/
/**
* The live Agent the host admits member operations from.
*
* Harness continuable delivery is authorized against the member's durable
* direct parent (`subagents.authorizeLineage`), which is the session that
* spawned it — the team's recorded captain. A captain acting from its own fork
* therefore commands members *through* that session:
*
* - while the recorded captain is resident, its Agent is used directly;
* - while it is cold, this resolves it through the public session controller
*   (`workspaceRegistry.create` + `sessionController.create` with the existing
*   session id — attach/resume only: no prompt, no model request, and the
*   durable `captainSessionId` is never rewritten);
* - when the composition exposes neither service, or the resume fails, the
*   operation fails with an explicit bounded error instead of migrating team
*   ownership to a session the host would reject at delivery time.
*
* @param ctx - the plugin context (injects `agents`).
* @param team - current team state.
* @param caller - the captain-side session performing the operation.
* @returns the caller itself, or the live recorded captain session.
*/
async function memberOperationParent(ctx, team, caller) {
	if (caller.id === team.captainSessionId) return caller;
	const resident = ctx.agents.get(team.captainSessionId);
	if (resident !== void 0) return resident;
	const resumed = await resumeLeadAnchor(ctx, team, caller);
	if (resumed !== void 0) return resumed;
	throw new Error(`member operations require the live captain session ${team.captainSessionId} that owns team "${team.name}"; this session is its fork and ${resumeUnavailableReason(ctx, team)}`);
}
/**
* Best-effort live anchor for scheduler calls: the recorded captain when
* resident, the resumed one when this composition can attach it, and
* `undefined` otherwise (the scheduler then keeps its existing
* registry-only behavior). Never throws, so mutating tools stay usable on
* compositions without a session controller.
* @param ctx - the plugin context (injects `agents`).
* @param team - the team whose recorded captain is the delivery parent.
* @param caller - the captain-side session performing the operation.
* @returns the anchor agent when one is live, else undefined.
*/
async function liveLeadAnchorAgent(ctx, team, caller) {
	if (caller.id === team.captainSessionId) return caller;
	const resident = ctx.agents.get(team.captainSessionId);
	if (resident !== void 0) return resident;
	return resumeLeadAnchor(ctx, team, caller);
}
/** Why the recorded captain could not be resumed, for one bounded error message. */
function resumeUnavailableReason(ctx, team) {
	if (optionalTeamServices(ctx).controller?.resolveAgent === void 0) return "this composition exposes no session controller to resume it, so add_member, member delivery and member drain are unavailable from the fork";
	return `resuming it through the session controller failed (its workspace is "${team.name}"'s workspace)`;
}
/** Public optional services used only to attach the recorded captain session. */
function optionalTeamServices(ctx) {
	const get = ctx.get;
	if (typeof get !== "function") return {};
	const read = (name) => {
		try {
			return get.call(ctx, name);
		} catch {
			return;
		}
	};
	return { controller: read("sessionController") };
}
/**
* Attach the team's recorded captain session in this process without sending a
* prompt: the Harness controller's create-with-existing-id path resumes the
* session and leaves every durable field (including `captainSessionId`)
* untouched.
* @returns the resumed Agent, or undefined when this composition cannot resume it.
*/
async function resumeLeadAnchor(ctx, team, caller) {
	const { controller } = optionalTeamServices(ctx);
	if (controller?.resolveAgent === void 0) return void 0;
	try {
		const result = await controller.resolveAgent(team.captainSessionId);
		if ("error" in result) throw new Error(`${result.error.code ?? "session_error"}: ${result.error.message ?? "agent activation failed"}`);
		return result.agent ?? ctx.agents.get(team.captainSessionId);
	} catch (error) {
		ctx.logger.warn(`metasteer-teams: could not resume the recorded captain session ${team.captainSessionId}: ${String(error)}`);
		return;
	}
}
async function stopTeamMemberActivations(ctx, captain, members, signal) {
	const memberIds = members.filter((member) => member.id !== "").map((member) => member.id);
	if (memberIds.length === 0) return;
	signal?.throwIfAborted();
	await drainMemberChildren(ctx.subagents, captain, memberIds);
}
async function haltTeamWork(input) {
	const halted = await withTeamLock(teamLockKey(input.stateRoot, input.teamId), async () => {
		const fresh = await requireFreshCaptainTeam(input.ctx, input.stateRoot, input.teamId, input.captain.id);
		if (fresh.halted === true) return {
			teamName: fresh.name,
			captainSessionId: fresh.captainSessionId,
			cancelledTasks: fresh.tasks.filter((task) => task.status === "cancelled").length,
			alreadyHalted: true,
			members: fresh.members.filter((member) => member.id !== "" && member.status !== "removed").map((member) => ({ ...member }))
		};
		const now = Date.now();
		let cancelledTasks = 0;
		for (const task of fresh.tasks) {
			if (TERMINAL_TASK_STATUSES.includes(task.status)) continue;
			cancelUnfinishedTask(task, "Stopped from the captain chat.");
			cancelledTasks += 1;
		}
		for (const member of fresh.members) {
			if (member.status === "removed") continue;
			member.status = "idle";
		}
		fresh.halted = true;
		fresh.haltedAt = now;
		await writeTeam(input.stateRoot, fresh);
		appendTeamEvent(input.ctx, captainSessionOf(input.ctx, fresh.captainSessionId, input.captain.session), "metasteer-teams/team-halted", {
			teamId: fresh.id,
			cancelledTasks
		});
		return {
			teamName: fresh.name,
			captainSessionId: fresh.captainSessionId,
			cancelledTasks,
			alreadyHalted: false,
			members: fresh.members.filter((member) => member.id !== "" && member.status !== "removed").map((member) => ({ ...member }))
		};
	});
	input.captain.cancel({ kind: "user" }, { keepInbox: true });
	const haltAnchor = input.captain.id === halted.captainSessionId ? input.captain : input.ctx.agents.get(halted.captainSessionId);
	if (haltAnchor === void 0) input.ctx.logger.warn(`metasteer-teams: captain session ${halted.captainSessionId} is not live; member activations of "${halted.teamName}" were not drained from this session`);
	else await stopTeamMemberActivations(input.ctx, haltAnchor, halted.members, input.signal);
	input.captain.cancel({ kind: "user" }, { keepInbox: true });
	return {
		teamName: halted.teamName,
		captainSessionId: halted.captainSessionId,
		cancelledTasks: halted.cancelledTasks,
		alreadyHalted: halted.alreadyHalted
	};
}
/** Web approval has no tool result in the captain's conversation. */
function stagedPlanApprovedContext(teamName) {
	return [
		`The user approved the staged MetasteerTeams plan "${teamName}" from the pre-run review UI.`,
		"Approval has committed; the scheduler owns dispatch of the approved team. Do not approve again, recreate the roster, or send messages merely to start assigned tasks.",
		"Acknowledge the approval and handle any reports or user work already pending. Yield only when waiting for members is the remaining action. Their reports will wake you automatically; do not busy-poll status or keep a turn running just to wait.",
		"On a report, inspect the result and coordinate the next necessary action. If work has since been halted, respect that state and resume only on an explicit user request."
	].join("\n");
}
/** Context queued after the human rejects a staged plan. */
function stagedPlanDiscardContext(teamName) {
	return [
		`The user discarded the staged MetasteerTeams plan "${teamName}" from the pre-run review UI.`,
		"That decision is final for this draft: it has been archived, no members were created, and no tasks may run.",
		"Do not call metasteer_teams_create, metasteer_teams_approve, or recreate a replacement team merely because the old team is no longer active.",
		"Wait for a later explicit user request. If the next user message is unrelated to MetasteerTeams, answer it normally and do not start a team."
	].join("\n");
}
/** Model-facing continuation that turns the review UI back into a conversation. */
function stagedPlanFeedbackContext(teamName) {
	return [
		`The user selected "Return to chat and revise" for the staged MetasteerTeams plan "${teamName}".`,
		"The existing staged plan is still the only draft. Do not create a replacement team, approve it, spawn members, edit the plan, or start work in this turn.",
		"Ask the user one concise, concrete question about what they want changed, then stop and wait for their answer.",
		"After the user answers, revise this same staged roster and DAG with one atomic metasteer_teams_edit_plan call, summarize the changes, and ask the user to review the updated plan again."
	].join("\n");
}
/**
* Register every `metasteer_teams_*` tool into the shared tools registry.
* @param ctx - the plugin context (injects `tools`).
* @param config - resolved tool config.
*/
function registerMetasteerTeamsTools(ctx, config) {
	installRetiredMemberGuard(ctx, config.stateDir);
	installMemberDelegationGuard(ctx, config.stateDir, config.memberMaxDepth ?? 0);
	installMailboxAdmission(ctx, config.stateDir);
	const scheduler = installTeamScheduler(ctx, {
		stateDir: config.stateDir,
		executionPrompt: config.executionPrompt,
		dispatch: dispatchMember
	});
	async function dispatchMember(captain, teamId, memberName, text, signal, mode, attemptId) {
		const root = stateRootOf(workspaceOf(captain), config);
		const recordSpawnError = async (reason) => {
			try {
				await withTeamLock(teamLockKey(root, teamId), async () => {
					const fresh = await requireFreshCaptainTeam(ctx, root, teamId, captain.id);
					const failed = fresh.members.find((item) => item.name === memberName && item.status !== "removed");
					if (failed === void 0 || failed.id !== "") return;
					failed.spawnError = reason;
					await writeTeam(root, fresh);
				});
			} catch (error) {
				ctx.logger.warn(`metasteer-teams: could not record the member start failure for ${memberName}: ${String(error)}`);
			}
		};
		let orphan;
		try {
			return await withTeamLock(teamLockKey(root, teamId), async () => {
				const team = await readTeam(root, teamId);
				if (team === void 0 || !await sessionLeadsTeamAsync(ctx, team, captain.id) || team.halted === true || team.phase === "staged") return false;
				const member = team.members.find((item) => item.name === memberName && item.status !== "removed");
				if (member === void 0 || member.stopping === true || team.tasks.some((task) => task.reassigning === true && task.assignee === memberName)) return false;
				if (attemptId !== void 0 && !team.tasks.some((task) => task.attemptId === attemptId && task.assignee === memberName && (task.status === "claimed" || task.status === "in_progress"))) return false;
				if (member.id !== "") return deliverToMember(ctx, captain, member.id, text, signal, mode);
				const selection = await resolveMemberLlmSelection(ctx, captain, {
					provider: member.provider,
					model: member.model,
					reasoningEffort: member.reasoningEffort,
					fallback: member.fallback
				}, signal);
				await spawnMember(ctx, memberRuntime(config), memberSelections, selection, captain, team, member, config.stateDir, signal, text, member.toolFilter, memberRelaxableDeny(config, member));
				orphan = { ...member };
				delete member.spawnError;
				await writeTeam(root, team);
				orphan = void 0;
				return true;
			});
		} catch (error) {
			if (orphan !== void 0) {
				await recordRetiredMemberIds(root, [orphan.id]);
				await stopTeamMemberActivations(ctx, captain, [orphan]);
			}
			let reason = String(error);
			if (error instanceof Error && typeof error.stack === "string" && error.stack !== "") reason = error.stack;
			ctx.logger.warn(`metasteer-teams: member dispatch failed for ${memberName}: ${String(error)}`);
			await recordSpawnError(reason);
			return false;
		}
	}
	const updatePlanBatch = async (captain, teamId, mutations, signal, allowPendingEdits = false) => {
		if (mutations.length === 0) throw new Error("at least one staged plan operation is required");
		const stateRoot = stateRootOf(workspaceOf(captain), config);
		return withTeamLock(teamLockKey(stateRoot, teamId), async () => {
			const fresh = await requireFreshCaptainTeam(ctx, stateRoot, teamId, captain.id);
			const staged = fresh.phase === "staged";
			if (!staged && !allowPendingEdits) requireStagedTeam(fresh);
			if (fresh.halted === true) throw new Error("team is halted; resume before editing tasks");
			if (!staged && mutations.some((mutation) => mutation.action !== "update_task")) throw new Error("a running team only permits update_task edits to pending, never-started tasks; roster and removal edits require a staged plan");
			for (const mutation of mutations) if (mutation.action === "update_member") {
				const member = requireMember(fresh, mutation.memberName);
				if (member.id !== "") throw new Error(`staged member "${member.name}" was already spawned`);
				const selection = await resolveMemberLlmSelection(ctx, captain, {
					provider: mutation.provider,
					model: mutation.model,
					reasoningEffort: trimmedOptional(mutation.reasoningEffort),
					fallback: member.fallback
				}, signal);
				member.role = trimmedOptional(mutation.role);
				member.provider = selection.provider;
				member.model = selection.model;
				member.reasoningEffort = selection.reasoningEffort;
				member.executionPrompt = trimmedOptional(mutation.executionPrompt);
				if (mutation.toolPolicy !== void 0) {
					const selected = memberToolSelection(config, captain, trimmedOptional(mutation.toolPolicy));
					member.toolPolicy = selected.toolPolicy;
					member.toolFilter = selected.toolFilter;
				}
			} else if (mutation.action === "update_task") {
				const task = requireTask(fresh, mutation.taskId);
				if (task.status !== "pending" || (task.attempt ?? 0) !== 0 || task.reassigning === true) throw new Error(`task "${task.id}" has already started and cannot be edited`);
				if (!staged && mutation.assignee === "captain") throw new Error("use reassign_task for captain takeover");
				const subject = mutation.subject.trim();
				if (subject === "") throw new Error("task subject must not be empty");
				task.subject = subject;
				task.description = trimmedOptional(mutation.description);
				task.assignee = trimmedOptional(mutation.assignee);
				task.dependencies = [...new Set(mutation.dependencies.map((item) => item.trim()).filter(Boolean))];
				task.updatedAt = Date.now();
			} else if (mutation.action === "add_task") {
				const subject = mutation.subject.trim();
				if (subject === "") throw new Error("task subject must not be empty");
				fresh.taskSeq += 1;
				const now = Date.now();
				fresh.tasks.push({
					id: `t${fresh.taskSeq}`,
					subject,
					description: trimmedOptional(mutation.description),
					status: "pending",
					assignee: trimmedOptional(mutation.assignee),
					dependencies: [...new Set(mutation.dependencies.map((item) => item.trim()).filter(Boolean))],
					attempt: 0,
					kind: "work",
					createdAt: now,
					updatedAt: now
				});
			} else if (mutation.action === "remove_task") {
				const task = requireTask(fresh, mutation.taskId);
				const dependent = fresh.tasks.find((candidate) => candidate.dependencies.includes(task.id));
				if (dependent !== void 0) throw new Error(`task "${task.id}" is still required by "${dependent.id}"; update that dependency before removing the task`);
				fresh.tasks = fresh.tasks.filter((candidate) => candidate.id !== task.id);
			} else {
				const member = requireMember(fresh, mutation.memberName);
				if (member.id !== "") throw new Error(`staged member "${member.name}" was already spawned`);
				const owned = fresh.tasks.filter((task) => task.assignee === member.name);
				if (owned.length > 0) throw new Error(`member "${member.name}" still owns planned tasks: ${owned.map((task) => task.id).join(", ")}; update or remove those tasks first`);
				fresh.members = fresh.members.filter((candidate) => candidate !== member);
			}
			validateStagedGraph(fresh, false);
			if (!staged) for (const mutation of mutations) {
				if (mutation.action !== "update_task") continue;
				const task = requireTask(fresh, mutation.taskId);
				const validation = validateCreateTask({
					...fresh,
					tasks: fresh.tasks.filter((item) => item.id !== task.id)
				}, task);
				if (!validation.ok) throw new Error(validation.error ?? "edited task violates the quality contract");
			}
			else fresh.planReviewState = "awaiting_review";
			signal?.throwIfAborted();
			await writeTeam(stateRoot, fresh);
			return fresh;
		});
	};
	const updateStagedPlanBatch = (captain, teamId, mutations, signal) => updatePlanBatch(captain, teamId, mutations, signal);
	const updateStagedPlan = async (captain, teamId, mutation, signal) => updateStagedPlanBatch(captain, teamId, [mutation], signal);
	const approveStagedTeam = async (captain, teamId, signal) => {
		const workspace = workspaceOf(captain);
		const stateRoot = stateRootOf(workspace, config);
		const runSignal = signal ?? new AbortController().signal;
		const approved = await withTeamLock(teamLockKey(stateRoot, teamId), async () => {
			const fresh = await requireFreshCaptainTeam(ctx, stateRoot, teamId, captain.id);
			requireStagedTeam(fresh);
			fresh.members = fresh.members.filter((member) => member.status !== "removed");
			validateStagedGraph(fresh, true);
			const selections = [];
			for (const member of fresh.members) {
				const selection = await resolveMemberLlmSelection(ctx, captain, {
					provider: member.provider,
					model: member.model,
					reasoningEffort: member.reasoningEffort,
					fallback: member.fallback
				}, runSignal);
				selections.push(selection);
				member.provider = selection.provider;
				member.model = selection.model;
				member.reasoningEffort = selection.reasoningEffort;
			}
			await validateMemberLlmSelections(ctx, selections, runSignal);
			fresh.phase = "running";
			delete fresh.planReviewState;
			fresh.approvedAt = Date.now();
			await writeTeam(stateRoot, fresh);
			return {
				teamId: fresh.id,
				members: fresh.members.length,
				tasks: fresh.tasks.length
			};
		});
		try {
			await scheduler.kickTeam(workspace, teamId, await liveLeadAnchorAgent(ctx, {
				captainSessionId: captain.id,
				name: teamId
			}, captain));
		} catch (error) {
			ctx.logger.warn(`metasteer-teams: post-approval kick failed for "${teamId}": ${String(error)}`);
		}
		return approved;
	};
	const continueStagedPlanning = async (captain, teamId) => {
		const stateRoot = stateRootOf(workspaceOf(captain), config);
		const prepared = await withTeamLock(teamLockKey(stateRoot, teamId), async () => {
			const fresh = await requireFreshCaptainTeam(ctx, stateRoot, teamId, captain.id);
			requireStagedTeam(fresh);
			if (fresh.planReviewState === "awaiting_feedback") return {
				teamName: fresh.name,
				alreadyWaiting: true
			};
			fresh.planReviewState = "awaiting_feedback";
			await writeTeam(stateRoot, fresh);
			return {
				teamName: fresh.name,
				alreadyWaiting: false
			};
		});
		if (prepared.alreadyWaiting) return {
			teamId,
			alreadyWaiting: true
		};
		captain.cancel({ kind: "user" }, { keepInbox: true });
		try {
			captain.followup(createUserMessage({
				content: [{
					type: "text",
					text: stagedPlanFeedbackContext(prepared.teamName)
				}],
				source: metasteerTeamsSource({ kind: "metasteer-teams" }, observedSessionFormatVersion(captain))
			}));
		} catch (error) {
			await withTeamLock(teamLockKey(stateRoot, teamId), async () => {
				const fresh = await requireFreshCaptainTeam(ctx, stateRoot, teamId, captain.id);
				requireStagedTeam(fresh);
				if (fresh.planReviewState === "awaiting_feedback") {
					fresh.planReviewState = "awaiting_review";
					await writeTeam(stateRoot, fresh);
				}
			});
			throw error;
		}
		return {
			teamId,
			alreadyWaiting: false
		};
	};
	const discardStagedTeam = async (captain, teamId) => {
		const stateRoot = stateRootOf(workspaceOf(captain), config);
		const discarded = await withTeamLock(teamLockKey(stateRoot, teamId), async () => {
			const fresh = await requireFreshCaptainTeam(ctx, stateRoot, teamId, captain.id);
			requireStagedTeam(fresh);
			appendTeamEvent(ctx, captainSessionOf(ctx, fresh.captainSessionId, captain.session), "metasteer-teams/plan-discarded", { teamId: fresh.id });
			await archiveTeamDir(stateRoot, fresh.id);
			return {
				teamId: fresh.id,
				teamName: fresh.name
			};
		});
		try {
			captain.inject(createUserMessage({
				content: [{
					type: "text",
					text: stagedPlanDiscardContext(discarded.teamName)
				}],
				source: metasteerTeamsSource({ kind: "metasteer-teams" }, observedSessionFormatVersion(captain))
			}));
		} catch (error) {
			ctx.logger.warn(`metasteer-teams: failed to inject discard context for "${discarded.teamId}": ${String(error)}`);
		}
		captain.cancel({ kind: "user" }, { keepInbox: true });
		return { teamId: discarded.teamId };
	};
	ctx.tools.register(defineTool({
		name: "metasteer_teams_create",
		description: "Create a team. Use approval=required for a two-phase plan: members and tasks remain unspawned/unclaimed until the user reviews the Web plan and explicitly approves it. Optional profiles expand their configured roster; seed profiles also expand template tasks, while captain profiles leave the graph for the Captain to design. approval=automatic preserves the legacy immediate-execution path.",
		parameters: {
			name: {
				type: "string",
				required: true,
				description: "Name for the new team (used as its stable id)."
			},
			description: {
				type: "string",
				description: "Team purpose / the goal the team will work on."
			},
			profile: {
				type: "string",
				description: "Optional configured profile name."
			},
			plan: {
				type: "object",
				additionalProperties: false,
				description: "Optional complete ordinary-work roster and DAG in one atomic call, instead of separate add_member/create_task rounds. Mutually exclusive with profile. For quality gates use create_task with the explicit quality contract.",
				properties: {
					members: {
						type: "array",
						required: true,
						items: {
							type: "object",
							additionalProperties: false,
							properties: {
								name: {
									type: "string",
									required: true
								},
								role: { type: "string" },
								provider: { type: "string" },
								model: { type: "string" },
								reasoning_effort: { type: "string" },
								tool_policy: {
									type: "string",
									description: "Optional owner-declared tool-policy id for this member."
								}
							}
						}
					},
					tasks: {
						type: "array",
						required: true,
						items: {
							type: "object",
							additionalProperties: false,
							properties: {
								id: {
									type: "string",
									required: true,
									description: "Local reference used by dependencies in this plan; the result maps it to a durable task id."
								},
								subject: {
									type: "string",
									required: true
								},
								description: { type: "string" },
								assignee: { type: "string" },
								dependencies: {
									type: "array",
									items: { type: "string" }
								}
							}
						}
					}
				}
			},
			approval: {
				type: "string",
				enum: ["required", "automatic"],
				description: "required stages the plan for explicit user review; automatic starts immediately. Defaults to automatic for API compatibility."
			}
		},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					team_id: {
						type: "string",
						required: true
					},
					team_name: {
						type: "string",
						required: true
					},
					captain_session_id: {
						type: "string",
						required: true
					},
					state_dir: {
						type: "string",
						required: true
					},
					phase: {
						type: "string",
						required: true
					},
					profile: { type: "string" },
					task_planning: { type: "string" },
					members: {
						type: "array",
						items: {
							type: "object",
							additionalProperties: false,
							properties: {
								member_name: {
									type: "string",
									required: true
								},
								member_id: {
									type: "string",
									required: true
								},
								member_role: { type: "string" },
								provider: {
									type: "string",
									required: true
								},
								model: {
									type: "string",
									required: true
								},
								reasoning_effort: { type: "string" },
								tool_policy: { type: "string" },
								status: {
									type: "string",
									required: true
								}
							}
						}
					},
					tasks: {
						type: "array",
						items: {
							type: "object",
							additionalProperties: false,
							properties: {
								task_id: {
									type: "string",
									required: true
								},
								seed_id: {
									type: "string",
									required: true
								},
								subject: {
									type: "string",
									required: true
								},
								status: {
									type: "string",
									required: true
								},
								kind: { type: "string" },
								assignee: { type: "string" },
								dependencies: {
									type: "array",
									items: { type: "string" },
									required: true
								}
							}
						}
					}
				}
			},
			render: (args, value) => [{
				type: "text",
				text: (value.phase === "staged" ? `Team "${value.team_name}" plan created under ${value.state_dir}. It is staged: finish the roster and DAG, then wait for the user to edit and approve it. Do not start or approve it yourself.` : `Team "${value.team_name}" created (id ${value.team_id}) under ${value.state_dir}. You are the captain.`) + (value.tasks === void 0 ? "" : "\n" + value.tasks.map((task) => `${task.task_id} [${task.seed_id}]: ${task.subject}; assignee=${task.assignee ?? "unassigned"}; dependencies=${task.dependencies.join(",")}`).join("\n"))
			}],
			presentationMeta: (_args, value) => ({
				team_id: value.team_id,
				team_name: value.team_name,
				captain_session_id: value.captain_session_id,
				phase: value.phase,
				...value.members === void 0 ? {} : { members: value.members.map((member) => ({
					id: member.member_id,
					name: member.member_name,
					role: member.member_role ?? "",
					status: member.status
				})) }
			})
		},
		async execute(args, exec) {
			const captain = requireCaptain(exec);
			const workspace = workspaceOf(captain);
			const stateRoot = stateRootOf(workspace, config);
			const teamName = args.name.trim();
			if (teamName === "") throw new Error("team name must not be empty");
			const teamId = sanitizeKey(teamName);
			const staged = args.approval === "required";
			const profileName = args.profile !== void 0 && args.profile.trim() !== "" ? args.profile.trim() : void 0;
			const inlinePlan = args.plan !== void 0 && !isEmptyInlinePlan(args.plan) ? args.plan : void 0;
			if (profileName !== void 0 && inlinePlan !== void 0) throw new Error("choose either a configured profile or an inline plan");
			const created = await withTeamLock(captainLockKey(stateRoot, captain.id), async () => {
				const current = await findTeamByParticipant(stateRoot, captain.id, await leadIdentityOfAsync(ctx, captain.session));
				if (current !== void 0) {
					const leads = await sessionLeadsTeamAsync(ctx, current, captain.id);
					const relationship = leads ? "lead" : "belong to";
					const guidance = leads ? "Use metasteer_teams_status and continue the existing team. Do not delete and recreate it merely to continue work. End it only when the user explicitly wants a separate new team." : "Continue your assigned member work and report to your captain; do not create a separate team.";
					throw new Error(`you already ${relationship} team "${current.name}" (id ${current.id}). ${guidance}`);
				}
				return withTeamLock(teamLockKey(stateRoot, teamId), async () => {
					if (await readTeam(stateRoot, teamId) !== void 0) throw new Error(`team id "${teamId}" is taken by another captain — pick a different team name`);
					if (profileName === void 0 && inlinePlan === void 0) {
						const state = {
							name: teamName,
							id: teamId,
							description: args.description,
							captainSessionId: captain.id,
							createdAt: Date.now(),
							members: [],
							tasks: [],
							taskSeq: 0,
							...staged ? {
								phase: "staged",
								planReviewState: "awaiting_review"
							} : {}
						};
						await createTeamDir(stateRoot, state);
						return {
							committed: true,
							state
						};
					}
					return initializeProfileTeam({
						ctx,
						config,
						memberSelections,
						captain,
						exec,
						stateRoot,
						teamName,
						teamId,
						profileName: profileName ?? "inline-plan",
						inlinePlan,
						description: args.description,
						staged
					});
				});
			});
			if (created.committed) {
				try {
					await scheduler.kickTeam(workspace, created.state.id, await liveLeadAnchorAgent(ctx, created.state, captain));
				} catch (error) {
					ctx.logger.warn(`metasteer-teams: post-create kick failed for "${created.state.id}": ${String(error)}`);
				}
				try {
					appendTeamEvent(ctx, captain.session, "metasteer-teams/team-created", {
						teamId: created.state.id,
						captainSessionId: captain.id,
						name: created.state.name,
						...created.state.description !== void 0 ? { description: created.state.description } : {},
						...created.state.profile?.name === void 0 ? {} : { profile: created.state.profile.name }
					});
					for (const member of created.state.members) appendTeamEvent(ctx, captain.session, "metasteer-teams/member-added", {
						teamId: created.state.id,
						memberId: member.id,
						name: member.name,
						...member.role === void 0 ? {} : { role: member.role }
					});
					for (const task of created.state.tasks) appendTeamEvent(ctx, captain.session, "metasteer-teams/task-created", {
						teamId: created.state.id,
						taskId: task.id,
						subject: task.subject,
						dependencies: task.dependencies,
						...task.assignee === void 0 ? {} : { assignee: task.assignee }
					});
				} catch (error) {
					ctx.logger.warn(`metasteer-teams: post-create events failed for "${created.state.id}": ${String(error)}`);
				}
			}
			const snapshot = await readTeam(stateRoot, created.state.id).catch(() => void 0) ?? created.state;
			if (snapshot.profile === void 0 && inlinePlan === void 0) return {
				team_id: snapshot.id,
				team_name: snapshot.name,
				captain_session_id: snapshot.captainSessionId,
				state_dir: join(stateRoot, snapshot.id),
				phase: snapshot.phase ?? "running"
			};
			return {
				team_id: snapshot.id,
				team_name: snapshot.name,
				captain_session_id: snapshot.captainSessionId,
				state_dir: join(stateRoot, snapshot.id),
				phase: snapshot.phase ?? "running",
				...snapshot.profile === void 0 ? {} : { profile: snapshot.profile.name },
				task_planning: snapshot.profile?.taskPlanning ?? "seed",
				members: snapshot.members.map((member) => ({
					member_name: member.name,
					member_id: member.id,
					...member.role === void 0 ? {} : { member_role: member.role },
					provider: member.provider ?? "",
					model: member.model ?? "",
					...member.reasoningEffort === void 0 ? {} : { reasoning_effort: member.reasoningEffort },
					...member.toolPolicy === void 0 ? {} : { tool_policy: member.toolPolicy },
					status: member.status
				})),
				tasks: snapshot.tasks.map((task) => ({
					task_id: task.id,
					seed_id: task.profileSeedId ?? "",
					subject: task.subject,
					status: task.status,
					...task.kind === void 0 ? {} : { kind: task.kind },
					...task.assignee === void 0 ? {} : { assignee: task.assignee },
					dependencies: task.dependencies
				}))
			};
		}
	}));
	ctx.tools.register(defineTool({
		name: "metasteer_teams_edit_plan",
		description: "Atomically revise an MetasteerTeams plan. While staged, edit tasks and roster without starting work. While running, only update_task is allowed, and only for pending tasks with no prior attempt: correct dependencies, assignees or descriptions before they start; newly ready work is scheduled after commit. Never edit active/finished attempts. Submit dependent edits in order. Never modify .metasteer-teams files directly.",
		parameters: { operations: {
			type: "array",
			required: true,
			description: "One atomic, ordered batch. Running teams allow only update_task for never-started pending tasks. If any operation is invalid, none of the edits are saved.",
			items: {
				type: "object",
				additionalProperties: false,
				properties: {
					action: {
						type: "string",
						required: true,
						enum: [
							"update_member",
							"update_task",
							"add_task",
							"remove_task",
							"remove_member"
						]
					},
					member_name: {
						type: "string",
						description: "Member name for update_member or remove_member."
					},
					task_id: {
						type: "string",
						description: "Task id for update_task or remove_task."
					},
					subject: {
						type: "string",
						description: "Required for add_task; optional replacement for update_task."
					},
					description: {
						type: "string",
						description: "Optional task description."
					},
					assignee: {
						type: "string",
						description: "Optional task assignee; an empty string moves it to the shared pool."
					},
					dependencies: {
						type: "array",
						items: { type: "string" },
						description: "Complete replacement dependency list for a task."
					},
					role: {
						type: "string",
						description: "Optional member role."
					},
					provider: {
						type: "string",
						description: "Optional member provider; defaults to the current staged route."
					},
					model: {
						type: "string",
						description: "Optional member model; defaults to the current staged route."
					},
					reasoning_effort: {
						type: "string",
						description: "Optional member reasoning effort."
					},
					execution_prompt: {
						type: "string",
						description: "Optional member-specific execution prompt."
					},
					tool_policy: {
						type: "string",
						description: "Optional owner-declared tool-policy id for this member; an empty string clears it back to the unchanged default tool set."
					}
				}
			}
		} },
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					status: {
						type: "string",
						required: true
					},
					team_id: {
						type: "string",
						required: true
					},
					members: {
						type: "number",
						required: true
					},
					tasks: {
						type: "number",
						required: true
					},
					dependencies: {
						type: "number",
						required: true
					},
					roster: {
						type: "array",
						items: { type: "string" },
						required: true
					},
					graph: {
						type: "array",
						items: { type: "string" },
						required: true
					}
				}
			},
			render: (_args, value) => [{
				type: "text",
				text: `${value.status === "staged" ? "Staged plan" : "Pending task graph"} updated atomically (${value.members} members, ${value.tasks} tasks, ${value.dependencies} dependencies). ${value.status === "staged" ? "No members were spawned and no tasks were scheduled." : "The scheduler will dispatch any newly ready work."}\n${value.graph.join("\n")}`
			}]
		},
		async execute(args, exec) {
			const captain = requireCaptain(exec);
			const workspace = workspaceOf(captain);
			const team = await requireCaptainTeam(ctx, workspace, config, captain);
			if (args.operations.length === 0) throw new Error("at least one staged plan operation is required");
			const mutations = args.operations.map((operation, index) => {
				const label = `operation ${index + 1} (${operation.action})`;
				if (operation.action === "update_member") {
					const memberName = operation.member_name?.trim() ?? "";
					if (memberName === "") throw new Error(`${label} requires member_name`);
					const member = requireMember(team, memberName);
					return {
						action: "update_member",
						memberName,
						role: operation.role ?? member.role,
						provider: operation.provider?.trim() || member.provider || "",
						model: operation.model?.trim() || member.model || "",
						reasoningEffort: operation.reasoning_effort ?? member.reasoningEffort,
						executionPrompt: operation.execution_prompt ?? member.executionPrompt,
						...operation.tool_policy === void 0 ? {} : { toolPolicy: operation.tool_policy }
					};
				}
				if (operation.action === "update_task") {
					const taskId = operation.task_id?.trim() ?? "";
					if (taskId === "") throw new Error(`${label} requires task_id`);
					const task = requireTask(team, taskId);
					return {
						action: "update_task",
						taskId,
						subject: operation.subject ?? task.subject,
						description: operation.description ?? task.description,
						assignee: operation.assignee ?? task.assignee,
						dependencies: operation.dependencies ?? task.dependencies
					};
				}
				if (operation.action === "add_task") {
					const subject = operation.subject?.trim() ?? "";
					if (subject === "") throw new Error(`${label} requires a non-empty subject`);
					return {
						action: "add_task",
						subject,
						description: operation.description,
						assignee: operation.assignee,
						dependencies: operation.dependencies ?? []
					};
				}
				if (operation.action === "remove_task") {
					const taskId = operation.task_id?.trim() ?? "";
					if (taskId === "") throw new Error(`${label} requires task_id`);
					return {
						action: "remove_task",
						taskId
					};
				}
				const memberName = operation.member_name?.trim() ?? "";
				if (memberName === "") throw new Error(`${label} requires member_name`);
				return {
					action: "remove_member",
					memberName
				};
			});
			const updated = await updatePlanBatch(captain, team.id, mutations, exec.signal, true);
			if (updated.phase !== "staged") await scheduler.kickTeam(workspace, team.id, await liveLeadAnchorAgent(ctx, team, captain));
			return {
				status: updated.phase ?? "running",
				team_id: updated.id,
				members: updated.members.length,
				tasks: updated.tasks.length,
				dependencies: updated.tasks.reduce((sum, task) => sum + task.dependencies.length, 0),
				roster: updated.members.map((member) => `${member.name} (${member.role || "member"}; ${member.provider ?? ""}/${member.model ?? ""})`),
				graph: updated.tasks.map((task) => `${task.id}: ${task.subject} -> ${task.assignee || "shared"}${task.dependencies.length === 0 ? "" : `; depends on ${task.dependencies.join(", ")}`}`)
			};
		}
	}));
	ctx.tools.register(defineTool({
		name: "metasteer_teams_approve",
		description: "Approve and start a staged team plan. Call this only in response to an explicit user approval in a new user turn; never call it during the turn that created or edited the plan. The Web Approve & Run button uses the same runtime directly.",
		parameters: { confirmation: {
			type: "string",
			required: true,
			description: "The user's explicit approval statement."
		} },
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					status: {
						type: "string",
						required: true
					},
					team_id: {
						type: "string",
						required: true
					},
					members: {
						type: "number",
						required: true
					},
					tasks: {
						type: "number",
						required: true
					}
				}
			},
			render: (_args, value) => [{
				type: "text",
				text: `Team ${value.team_id} approved and running (${value.members} members, ${value.tasks} tasks).`
			}]
		},
		async execute(args, exec) {
			if (args.confirmation.trim() === "") throw new Error("explicit user approval text is required");
			const captain = requireCaptain(exec);
			const team = await requireCaptainTeam(ctx, workspaceOf(captain), config, captain);
			const approved = await approveStagedTeam(captain, team.id, exec.signal);
			return {
				status: "running",
				team_id: approved.teamId,
				members: approved.members,
				tasks: approved.tasks
			};
		}
	}));
	ctx.tools.register(defineTool({
		name: "metasteer_teams_add_member",
		description: "Add a member to the team roster. Planning and idle roster rows do not call a model. After approval, the member session starts with its first ready task or explicit message and remains durable for later work.",
		parameters: {
			name: {
				type: "string",
				required: true,
				description: "Unique member name inside the team."
			},
			role: {
				type: "string",
				description: "Role of the member (e.g. researcher, engineer, reviewer)."
			},
			provider: {
				type: "string",
				description: "Optional LLM provider route. Use only when the user explicitly requests a different provider; requires model. Omit to use the configured member route (memberLlmProvider/memberModel) or the captain's current route."
			},
			model: {
				type: "string",
				description: "Optional model override (used verbatim, including any \"/\" in the id). Omit for the configured memberModel default (paired with memberLlmProvider when set) or the captain's current model."
			},
			reasoning_effort: {
				type: "string",
				description: "Optional reasoning effort override: one of the target model's supported effort ids, or \"default\" to force its default. When omitted, the captain's effort is inherited only for the same provider/model; a changed route uses the target default."
			},
			executionPrompt: {
				type: "string",
				description: "Optional member-specific execution prompt. It remains editable while staged."
			},
			tool_policy: {
				type: "string",
				description: "Optional id of a tool policy declared by the deployment owner (config toolPolicies). It restricts which global tools this member sees and may invoke: a policy allow-list also keeps the four coordination tools, and captain-only tools can never be reopened. Omit for the unchanged default tool set."
			}
		},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					member_name: {
						type: "string",
						required: true
					},
					member_id: {
						type: "string",
						required: true
					},
					provider: {
						type: "string",
						required: true
					},
					model: {
						type: "string",
						required: true
					},
					reasoning_effort: { type: "string" },
					tool_policy: { type: "string" },
					status: {
						type: "string",
						required: true
					},
					phase: {
						type: "string",
						required: true
					}
				}
			},
			render: (args, value) => [{
				type: "text",
				text: (value.phase === "staged" ? `Member "${value.member_name}" added to the staged roster (${value.provider}/${value.model}); no child was spawned.` : `Member "${value.member_name}" added (session ${value.member_id || "starts with first ready task"}, ${value.provider}/${value.model}${value.reasoning_effort === void 0 ? "" : `, reasoning ${value.reasoning_effort}`}, status ${value.status}).`) + (value.tool_policy === void 0 ? "" : ` Tool policy "${value.tool_policy}" applies to this member.`)
			}]
		},
		async execute(args, exec) {
			const captain = requireCaptain(exec);
			const workspace = workspaceOf(captain);
			const stateRoot = stateRootOf(workspace, config);
			const team = await requireCaptainTeam(ctx, workspace, config, captain);
			const created = await withTeamLock(teamLockKey(stateRoot, team.id), async () => {
				const fresh = await requireFreshCaptainTeam(ctx, stateRoot, team.id, captain.id);
				const memberName = args.name.trim();
				if (memberName === "") throw new Error("member name must not be empty");
				const memberKey = sanitizeKey(memberName);
				if (memberKey === "captain") throw new Error(`member name "${args.name}" is reserved for the captain`);
				if (fresh.members.some((candidate) => sanitizeKey(candidate.name) === memberKey)) throw new Error(`member name "${args.name}" has already been used in team "${fresh.name}"`);
				if (fresh.members.filter((candidate) => candidate.status !== "removed").length >= config.maxMembers) throw new Error(`team "${fresh.name}" is at its member cap (${config.maxMembers})`);
				const selection = await resolveMemberLlmSelection(ctx, captain, {
					provider: trimmedOptional(args.provider),
					model: trimmedOptional(args.model),
					defaultModel: config.memberModel,
					defaultProvider: config.memberLlmProvider,
					reasoningEffort: trimmedOptional(args.reasoning_effort),
					fallback: config.fallback
				}, exec.signal);
				const toolSelection = memberToolSelection(config, captain, trimmedOptional(args.tool_policy));
				const member = {
					id: "",
					name: memberName,
					role: args.role,
					provider: selection.provider,
					model: selection.model,
					reasoningEffort: selection.reasoningEffort,
					...selection.fallback === void 0 ? {} : { fallback: selection.fallback },
					executionPrompt: trimmedOptional(args.executionPrompt),
					...toolSelection,
					joinedAt: Date.now(),
					status: "idle"
				};
				await validateMemberLlmSelections(ctx, [selection], exec.signal);
				fresh.members.push(member);
				await writeTeam(stateRoot, fresh);
				appendTeamEvent(ctx, captainSessionOf(ctx, fresh.captainSessionId, captain.session), "metasteer-teams/member-added", {
					teamId: fresh.id,
					memberId: member.id,
					name: member.name,
					...member.role !== void 0 ? { role: member.role } : {}
				});
				return {
					member_name: member.name,
					member_id: member.id,
					provider: selection.provider,
					model: selection.model,
					...selection.reasoningEffort === void 0 ? {} : { reasoning_effort: selection.reasoningEffort },
					...member.toolPolicy === void 0 ? {} : { tool_policy: member.toolPolicy },
					status: member.status,
					phase: fresh.phase ?? "running"
				};
			});
			await scheduler.kickMember(workspace, team.id, created.member_name, await liveLeadAnchorAgent(ctx, team, captain));
			const latest = (await readTeam(stateRoot, team.id))?.members.find((member) => member.name === created.member_name);
			return latest === void 0 ? created : {
				...created,
				member_id: latest.id,
				status: latest.status
			};
		}
	}));
	ctx.tools.register(defineTool({
		name: "metasteer_teams_remove_member",
		description: "Remove a member safely: revoke its current attempts, return all unfinished owned tasks to the shared pending pool, interrupt its live turn, and mark it removed.",
		parameters: { name: {
			type: "string",
			required: true,
			description: "Name of the member to remove."
		} },
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					member_name: {
						type: "string",
						required: true
					},
					status: {
						type: "string",
						required: true
					},
					requeued_tasks: {
						type: "array",
						items: { type: "string" },
						required: true
					}
				}
			},
			render: (args, value) => [{
				type: "text",
				text: `Member "${value.member_name}" removed (status ${value.status}); requeued tasks: ${value.requeued_tasks.join(", ") || "none"}.`
			}]
		},
		async execute(args, exec) {
			const captain = requireCaptain(exec);
			const workspace = workspaceOf(captain);
			const stateRoot = stateRootOf(workspace, config);
			const team = await requireCaptainTeam(ctx, workspace, config, captain);
			const revoked = await withTeamLock(teamLockKey(stateRoot, team.id), async () => {
				const fresh = await requireFreshCaptainTeam(ctx, stateRoot, team.id, captain.id);
				const member = fresh.members.find((item) => item.name === args.name);
				if (member === void 0) throw new Error(`no member \"${args.name}\" in team \"${fresh.name}\"`);
				const requeued = [];
				for (const task of fresh.tasks) {
					if (task.assignee !== member.name || task.status === "completed") continue;
					invalidateTaskAttempt(task);
					task.reassigning = false;
					requeued.push(task.id);
				}
				member.status = "removed";
				await discardMailboxMessages(stateRoot, fresh.id, member.name, (await readUnreadMailbox(stateRoot, fresh.id, member.name)).map((message) => message.id));
				await writeTeam(stateRoot, fresh);
				appendTeamEvent(ctx, captainSessionOf(ctx, fresh.captainSessionId, captain.session), "metasteer-teams/member-removed", {
					teamId: fresh.id,
					memberId: member.id
				});
				return {
					member: { ...member },
					requeued
				};
			});
			if (revoked.member.id !== "") {
				await recordRetiredMemberIds(stateRoot, [revoked.member.id]);
				await stopTeamMemberActivations(ctx, await memberOperationParent(ctx, team, captain), [revoked.member], exec.signal);
			}
			await scheduler.kickTeam(workspace, team.id, await liveLeadAnchorAgent(ctx, team, captain));
			return {
				member_name: revoked.member.name,
				status: revoked.member.status,
				requeued_tasks: revoked.requeued
			};
		}
	}));
	ctx.tools.register(defineTool({
		name: "metasteer_teams_create_task",
		description: "Create a task in your team's task list. Use kind=work (default) for research, repository audits and general tasks. kind=review is only a quality gate for an existing implementation/repair task via reviewedTaskId. Every call must include a non-empty subject, including verification and review tasks. Tasks can depend on other tasks (dependencies): a task is only claimable once every dependency is completed. Optionally assign it to a member, who still claims it before working.",
		parameters: {
			subject: {
				type: "string",
				required: true,
				description: "Required non-empty title for this task. Never omit it, including for verification or review tasks."
			},
			description: {
				type: "string",
				description: "What needs to be done, in detail."
			},
			dependencies: {
				type: "array",
				items: { type: "string" },
				description: "Task ids this task depends on (must be completed before this task can be claimed)."
			},
			assignee: {
				type: "string",
				description: "Member name when an owner is specified. Omission puts this task in the shared pool; roles, subjects and descriptions do not assign an owner."
			},
			kind: {
				type: "string",
				enum: [
					"work",
					"requirements",
					"implementation",
					"verification",
					"review",
					"repair",
					"integration"
				],
				description: "Explicit task kind. Omission means work with no quality gates, even if the subject says implementation/review. Quality kinds require a contract. An implementation may be planned before requirements passes when its dependency chain includes that requirements task."
			},
			round: {
				type: "number",
				description: "1-based review / requirements / repair round."
			},
			objective: {
				type: "string",
				description: "Required non-empty objective for quality kinds."
			},
			inScope: {
				type: "array",
				items: { type: "string" },
				description: "Workspace-relative POSIX paths this task may change."
			},
			outOfScope: {
				type: "array",
				items: { type: "string" },
				description: "Workspace-relative POSIX paths this task must not change."
			},
			acceptance: {
				type: "array",
				items: { type: "string" },
				description: "Acceptance criteria. Required for quality kinds."
			},
			verify: {
				type: "array",
				items: { type: "string" },
				description: "Verification commands. Required for implementation/repair."
			},
			deliverables: {
				type: "array",
				items: { type: "string" },
				description: "Expected deliverable paths or names."
			},
			nonGoals: {
				type: "array",
				items: { type: "string" },
				description: "Explicit non-goals."
			},
			reviewedTaskId: {
				type: "string",
				description: "Existing MetasteerTeams implementation/repair task id. Required for kind=review; an external repository audit is kind=work."
			},
			sourceTaskId: {
				type: "string",
				description: "Source implementation/artifact. Required for kind=repair."
			},
			sourceFindingIds: {
				type: "array",
				items: { type: "string" },
				description: "Finding ids this repair must close."
			},
			coverageOf: {
				type: "array",
				items: { type: "string" },
				description: "User-constraint / goal items this task covers."
			},
			resume: {
				type: "boolean",
				description: "If true, clear halted in the same lock before creating the task."
			},
			resumeReason: {
				type: "string",
				description: "Required non-empty reason when resume=true."
			}
		},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					task_id: {
						type: "string",
						required: true
					},
					subject: {
						type: "string",
						required: true
					},
					status: {
						type: "string",
						required: true
					},
					kind: {
						type: "string",
						required: true
					},
					assignee: { type: "string" }
				}
			},
			render: (args, value) => [{
				type: "text",
				text: `Task "${value.subject}" created as ${value.task_id} (status ${value.status}, kind ${value.kind}, ${value.assignee ? `assigned to ${value.assignee}` : "unassigned shared pool"}).`
			}]
		},
		async execute(args, exec) {
			const captain = requireCaptain(exec);
			const workspace = workspaceOf(captain);
			const stateRoot = stateRootOf(workspace, config);
			const team = await requireCaptainTeam(ctx, workspace, config, captain);
			const input = normalizeBlankOptionalTaskFields(args);
			const created = await withTeamLock(teamLockKey(stateRoot, team.id), async () => {
				const fresh = await requireFreshCaptainTeam(ctx, stateRoot, team.id, captain.id);
				const gate = validateCreateTask(fresh, {
					subject: input.subject,
					description: input.description,
					dependencies: input.dependencies,
					assignee: input.assignee,
					kind: input.kind,
					round: input.round,
					objective: input.objective,
					inScope: input.inScope,
					outOfScope: input.outOfScope,
					acceptance: input.acceptance,
					verify: input.verify,
					deliverables: input.deliverables,
					nonGoals: input.nonGoals,
					reviewedTaskId: input.reviewedTaskId,
					sourceTaskId: input.sourceTaskId,
					sourceFindingIds: input.sourceFindingIds,
					coverageOf: input.coverageOf,
					resume: input.resume,
					resumeReason: input.resumeReason
				});
				if (!gate.ok) throw new Error(gate.error ?? "create_task rejected by quality gates");
				if (fresh.halted === true) {
					const resumed = resumeTeamState(fresh, args.resumeReason ?? "");
					if (resumed.status !== "resumed" || resumed.team === void 0) throw new Error(resumed.error ?? "team is halted; call metasteer_teams_resume or pass resume=true with resumeReason");
					fresh.halted = false;
					fresh.haltedAt = void 0;
					appendTeamEvent(ctx, captainSessionOf(ctx, fresh.captainSessionId, captain.session), "metasteer-teams/team-resumed", {
						teamId: fresh.id,
						reason: args.resumeReason ?? ""
					});
				}
				const dependencies = args.dependencies ?? [];
				for (const dependency of dependencies) if (!fresh.tasks.some((task) => task.id === dependency)) throw new Error(`dependency "${dependency}" does not exist in team "${fresh.name}"`);
				if (args.assignee !== void 0) requireMember(fresh, args.assignee);
				const kind = gate.kind ?? "work";
				const objective = kind === "review" || kind === "requirements" ? sanitizeReviewObjective(input.objective) : input.objective;
				const acceptance = kind === "review" || kind === "requirements" ? sanitizeReviewAcceptance(input.acceptance) : input.acceptance;
				const task = {
					id: `t${fresh.taskSeq + 1}`,
					subject: args.subject,
					description: args.description,
					status: "pending",
					assignee: args.assignee,
					dependencies,
					attempt: 0,
					createdAt: Date.now(),
					updatedAt: Date.now(),
					kind,
					...args.round === void 0 ? {} : { round: args.round },
					...objective === void 0 ? {} : { objective },
					...input.inScope === void 0 ? {} : { inScope: input.inScope },
					...input.outOfScope === void 0 ? {} : { outOfScope: input.outOfScope },
					...acceptance === void 0 ? {} : { acceptance },
					...input.verify === void 0 ? {} : { verify: input.verify },
					...input.deliverables === void 0 ? {} : { deliverables: input.deliverables },
					...input.nonGoals === void 0 ? {} : { nonGoals: input.nonGoals },
					...input.reviewedTaskId === void 0 ? {} : { reviewedTaskId: input.reviewedTaskId },
					...input.sourceTaskId === void 0 ? {} : { sourceTaskId: input.sourceTaskId },
					...input.sourceFindingIds === void 0 ? {} : { sourceFindingIds: input.sourceFindingIds },
					...input.coverageOf === void 0 ? {} : { coverageOf: input.coverageOf }
				};
				fresh.taskSeq += 1;
				fresh.tasks.push(task);
				await writeTeam(stateRoot, fresh);
				appendTeamEvent(ctx, captainSessionOf(ctx, fresh.captainSessionId, captain.session), "metasteer-teams/task-created", {
					teamId: fresh.id,
					taskId: task.id,
					subject: task.subject,
					dependencies: task.dependencies,
					...task.assignee !== void 0 ? { assignee: task.assignee } : {},
					...task.kind === void 0 ? {} : { kind: task.kind },
					...task.round === void 0 ? {} : { round: task.round }
				});
				return {
					task_id: task.id,
					subject: task.subject,
					status: task.status,
					kind: taskKindOf(task),
					...task.assignee !== void 0 ? { assignee: task.assignee } : {}
				};
			});
			await scheduler.kickTeam(workspace, team.id, await liveLeadAnchorAgent(ctx, team, captain));
			return created;
		}
	}));
	ctx.tools.register(defineTool({
		name: "metasteer_teams_reassign_task",
		description: "Atomically retry, reassign, or let the captain take over one ready unfinished/failed task. The old attempt is revoked before its member is interrupted, so late updates cannot overwrite the new owner. Use assignee=\"captain\" only when you will finish that task in this turn; a captain can own only one unfinished takeover at a time, and an unfinished takeover returns to the member pool when the captain becomes idle.",
		parameters: {
			task_id: {
				type: "string",
				required: true,
				description: "Task to retry/reassign."
			},
			assignee: {
				type: "string",
				required: true,
				description: "Active member name, or \"captain\" for captain takeover."
			},
			reason: {
				type: "string",
				description: "Why the task is being retried or reassigned."
			}
		},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					task_id: {
						type: "string",
						required: true
					},
					previous_assignee: {
						type: "string",
						required: true
					},
					assignee: {
						type: "string",
						required: true
					},
					status: {
						type: "string",
						required: true
					},
					attempt: {
						type: "number",
						required: true
					},
					attempt_id: { type: "string" }
				}
			},
			render: (_args, value) => [{
				type: "text",
				text: `Task ${value.task_id} reassigned ${value.previous_assignee || "unassigned"} → ${value.assignee} (attempt ${value.attempt}, status ${value.status}${value.attempt_id ? `, attempt_id ${value.attempt_id}` : ""}).`
			}]
		},
		async execute(args, exec) {
			const captain = requireCaptain(exec);
			const workspace = workspaceOf(captain);
			const stateRoot = stateRootOf(workspace, config);
			const team = await requireCaptainTeam(ctx, workspace, config, captain);
			const target = args.assignee.trim();
			if (target === "") throw new Error("reassignment assignee must not be empty");
			const revoked = await withTeamLock(teamLockKey(stateRoot, team.id), async () => {
				const fresh = await requireFreshCaptainTeam(ctx, stateRoot, team.id, captain.id);
				const task = requireTask(fresh, args.task_id);
				if (task.status === "completed") throw new Error(`completed task ${task.id} is immutable and cannot be reassigned`);
				if (task.reassigning === true) {
					const previousMember = fresh.members.find((member) => member.id === task.handoffFromMemberId && member.stopping === true);
					if (task.assignee !== target || previousMember === void 0) throw new Error(`task ${task.id} is already being reassigned`);
					return {
						previousAssignee: previousMember.name,
						previousMember: { ...previousMember },
						handoffId: task.handoffId
					};
				}
				const targetMember = target === "captain" ? void 0 : requireMember(fresh, target);
				if (target === "captain") {
					const busy = captainOpenTask(fresh, task.id);
					if (busy !== void 0) throw new Error(`captain is busy with ${busy.id}; complete or reassign it before taking over ${task.id}`);
					const pending = unsatisfiedDependencies(fresh.tasks, task.dependencies);
					if (pending.length > 0) throw new Error(`task ${task.id} is blocked by unfinished dependencies: ${pending.join(", ")} — complete them before captain takeover`);
				} else if (targetMember !== void 0) {
					const busy = memberOpenTask(fresh, targetMember.name, task.id);
					if (busy !== void 0) throw new Error(`member "${targetMember.name}" is busy with ${busy.id}; finish or reassign it first`);
				}
				const previousAssignee = task.assignee ?? "";
				const previousMember = task.status !== "claimed" && task.status !== "in_progress" || task.assignee === void 0 || task.assignee === "captain" ? void 0 : fresh.members.find((member) => member.name === task.assignee && member.status !== "removed");
				invalidateTaskAttempt(task, target, true);
				if (previousMember !== void 0) {
					previousMember.stopping = true;
					task.handoffFromMemberId = previousMember.id;
					await discardMailboxMessages(stateRoot, fresh.id, previousMember.name, (await readUnreadMailbox(stateRoot, fresh.id, previousMember.name)).map((message) => message.id));
				}
				await writeTeam(stateRoot, fresh);
				return {
					previousAssignee,
					previousMember: previousMember === void 0 ? void 0 : { ...previousMember },
					handoffId: task.handoffId
				};
			});
			let quiescenceError;
			if (revoked.previousMember !== void 0) try {
				await stopTeamMemberActivations(ctx, await memberOperationParent(ctx, team, captain), [revoked.previousMember], exec.signal);
			} catch (error) {
				quiescenceError = error;
			}
			await withTeamLock(teamLockKey(stateRoot, team.id), async () => {
				const fresh = await requireFreshCaptainTeam(ctx, stateRoot, team.id, captain.id);
				const task = requireTask(fresh, args.task_id);
				if (task.handoffId !== revoked.handoffId || task.assignee !== target || task.reassigning !== true) throw new Error(`task ${task.id} changed during reassignment; refusing to overwrite the newer state`);
				task.reassigning = quiescenceError !== void 0;
				if (quiescenceError === void 0) {
					const previous = fresh.members.find((member) => member.id === revoked.previousMember?.id);
					if (previous !== void 0) delete previous.stopping;
					delete task.handoffFromMemberId;
				}
				if (quiescenceError === void 0 && target === "captain") {
					beginTaskAttempt(task, CAPTAIN_KEY);
					task.status = "in_progress";
					task.updatedAt = Date.now();
				}
				await writeTeam(stateRoot, fresh);
				appendTeamEvent(ctx, captain.session, "metasteer-teams/task-updated", {
					teamId: fresh.id,
					taskId: task.id,
					status: task.status,
					assignee: task.assignee,
					...args.reason === void 0 ? {} : { output: `Reassigned: ${args.reason}` }
				});
			});
			if (quiescenceError !== void 0) throw quiescenceError;
			if (target !== "captain") await scheduler.kickMember(workspace, team.id, target, await liveLeadAnchorAgent(ctx, team, captain));
			const current = await readTeam(stateRoot, team.id);
			const task = current === void 0 ? void 0 : requireTask(current, args.task_id);
			if (task === void 0) throw new Error(`team "${team.name}" ended during reassignment`);
			return {
				task_id: task.id,
				previous_assignee: revoked.previousAssignee,
				assignee: task.assignee ?? "",
				status: task.status,
				attempt: task.attempt ?? 0,
				...task.attemptId === void 0 ? {} : { attempt_id: task.attemptId }
			};
		}
	}));
	ctx.tools.register(defineTool({
		name: "metasteer_teams_claim_task",
		description: "Members claim their own ready task or read their existing attempt_id. Captains must use reassign_task to assign and wake a member; claim_task does not dispatch work. A member cannot own a second unfinished task. The returned attempt_id is required for updates and becomes stale after retry/reassignment.",
		parameters: {
			task_id: {
				type: "string",
				required: true,
				description: "The task id to claim."
			},
			assignee: {
				type: "string",
				description: "Deprecated: claim_task only supports a member claiming its own task. Captains must use reassign_task."
			}
		},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					task_id: {
						type: "string",
						required: true
					},
					status: {
						type: "string",
						required: true
					},
					assignee: {
						type: "string",
						required: true
					},
					attempt: {
						type: "number",
						required: true
					},
					attempt_id: { type: "string" },
					task_details: {
						type: "string",
						required: true
					}
				}
			},
			render: (args, value) => [{
				type: "text",
				text: `Task ${value.task_id} claimed by ${value.assignee} (attempt ${value.attempt}${value.attempt_id ? `, attempt_id ${value.attempt_id}` : ""}, status ${value.status}).\n${value.task_details}`
			}]
		},
		async execute(args, exec) {
			const caller = requireCaptain(exec);
			const workspace = workspaceOf(caller);
			const stateRoot = stateRootOf(workspace, config);
			const team = await requireParticipantTeam(ctx, workspace, config, caller);
			return withTeamLock(teamLockKey(stateRoot, team.id), async () => {
				const { team: fresh, identity } = await requireFreshParticipant(ctx, stateRoot, team.id, caller.id);
				const task = requireTask(fresh, args.task_id);
				if (task.reassigning === true) throw new Error(`task ${task.id} is being reassigned; wait for the handoff to finish`);
				const requestedAssignee = typeof args.assignee === "string" && args.assignee.trim() !== "" ? args.assignee.trim() : void 0;
				let assignee = task.assignee;
				if (identity.kind === "captain") {
					if (requestedAssignee !== void 0 || task.assignee !== "captain" || task.status !== "claimed" && task.status !== "in_progress") throw new Error("claim_task is for members claiming their own task; captains must use metasteer_teams_reassign_task to assign and wake a member");
				} else {
					if (requestedAssignee !== void 0 && requestedAssignee !== identity.name) throw new Error("members cannot set assignee when claiming a task");
					if (assignee !== void 0 && assignee !== identity.name) throw new Error(`task ${task.id} is assigned to "${assignee}", not you`);
					assignee = identity.name;
				}
				if (task.status === "claimed" || task.status === "in_progress") {
					if (assignee === void 0 || task.assignee !== assignee) throw new Error(`task ${task.id} is already claimed by "${task.assignee ?? "nobody"}"`);
					return {
						task_details: taskDetails(fresh, task),
						task_id: task.id,
						status: task.status,
						assignee,
						attempt: task.attempt ?? 0,
						...task.attemptId === void 0 ? {} : { attempt_id: task.attemptId }
					};
				}
				const pending = unsatisfiedDependencies(fresh.tasks, task.dependencies);
				if (pending.length > 0) throw new Error(`task ${task.id} is blocked by unfinished dependencies: ${pending.join(", ")} — complete them first`);
				const transition = transitionError(task.status, "claimed");
				if (transition !== void 0) throw new Error(transition);
				if (assignee === void 0) throw new Error("claiming an unassigned task needs an assignee (claim on behalf of a member)");
				const busy = memberOpenTask(fresh, assignee, task.id);
				if (busy !== void 0) throw new Error(`member "${assignee}" is busy with ${busy.id}; finish or reassign it first`);
				const attemptId = beginTaskAttempt(task, assignee);
				await writeTeam(stateRoot, fresh);
				appendTeamEvent(ctx, captainSessionOf(ctx, fresh.captainSessionId, caller.session), "metasteer-teams/task-updated", {
					teamId: fresh.id,
					taskId: task.id,
					status: task.status,
					assignee: task.assignee
				});
				return {
					task_details: taskDetails(fresh, task),
					task_id: task.id,
					status: task.status,
					assignee: task.assignee ?? "",
					attempt: task.attempt ?? 0,
					attempt_id: attemptId
				};
			});
		}
	}));
	ctx.tools.register(defineTool({
		name: "metasteer_teams_update_task",
		description: "Update a task status/output. Members must supply the current attempt_id returned by claim_task; stale attempts are rejected after takeover/reassignment. Terminal results are immutable, but owners and the captain can append acceptanceResults/commandsRun/evidence_note as attributed supplemental evidence, without reclaiming or changing the verdict. A captain must use reassign_task(assignee=\"captain\") before updating active member-owned work.",
		parameters: {
			task_id: {
				type: "string",
				required: true,
				description: "The task id to update."
			},
			attempt_id: {
				type: "string",
				description: "Members must explicitly include the current attempt_id from their assignment/claim in EVERY update, including failed reviews with findings. If omitted, retry with the same current id; omission does not revoke the attempt."
			},
			status: {
				type: "string",
				enum: [
					"in_progress",
					"completed",
					"failed",
					"cancelled"
				],
				description: "New status (in_progress, completed, failed, cancelled)."
			},
			output: {
				type: "string",
				description: "Original result summary; immutable after completion/failure."
			},
			evidence_note: {
				type: "string",
				description: "Append-only supplementary observation on a terminal task. Does not reopen work or change the original result."
			},
			verdict: {
				type: "string",
				enum: [
					"pass",
					"needs_revision",
					"reject"
				],
				description: "Required for completing requirements/review. needs_revision and reject must fail the task."
			},
			findings: {
				type: "array",
				items: {
					type: "object",
					additionalProperties: false,
					properties: {
						id: {
							type: "string",
							required: true
						},
						severity: {
							type: "string",
							enum: [
								"low",
								"medium",
								"high",
								"blocker"
							],
							required: true
						},
						problem: {
							type: "string",
							required: true
						},
						requiredFix: {
							type: "string",
							required: true
						},
						file: { type: "string" },
						line: { type: "number" },
						resolved: { type: "boolean" }
					}
				},
				description: "Structured review findings. Required when verdict is needs_revision or reject; each item needs id, severity, problem, and requiredFix."
			},
			changedPaths: {
				type: "array",
				items: { type: "string" },
				description: "Workspace-relative POSIX paths changed by this implementation/repair."
			},
			acceptanceResults: {
				type: "array",
				items: {
					type: "object",
					additionalProperties: false,
					properties: {
						criterion: {
							type: "string",
							required: true
						},
						status: {
							type: "string",
							enum: ["passed", "failed"],
							required: true
						},
						evidence: { type: "string" }
					}
				},
				description: "Acceptance evidence in contract order: {criterion, status:\"passed\"|\"failed\", evidence?}. Supply one item per acceptance criterion."
			},
			commandsRun: {
				type: "array",
				items: {
					type: "object",
					additionalProperties: false,
					properties: {
						command: {
							type: "string",
							required: true
						},
						status: {
							type: "string",
							enum: ["passed", "failed"],
							required: true
						},
						exitCode: { type: "number" },
						evidence: { type: "string" }
					}
				},
				description: "Verification evidence in contract order: {command, status:\"passed\"|\"failed\", exitCode?, evidence?}. Supply one item per verify command."
			}
		},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					task_id: {
						type: "string",
						required: true
					},
					status: {
						type: "string",
						required: true
					},
					output: { type: "string" },
					attempt: {
						type: "number",
						required: true
					},
					attempt_id: { type: "string" },
					evidence_count: { type: "number" },
					follow_up: { type: "string" }
				}
			},
			render: (args, value) => [{
				type: "text",
				text: `Task ${value.task_id} attempt ${value.attempt} → ${value.status}${value.output !== void 0 ? `\nOutput: ${value.output}` : ""}${value.evidence_count === void 0 ? "" : `\nSupplemental evidence records: ${value.evidence_count}. Original result unchanged.`}${value.follow_up ? `\n${value.follow_up}` : ""}`
			}]
		},
		async execute(args, exec) {
			const caller = requireCaptain(exec);
			const workspace = workspaceOf(caller);
			const stateRoot = stateRootOf(workspace, config);
			const team = await requireParticipantTeam(ctx, workspace, config, caller);
			let followUpMessage;
			const updated = await withTeamLock(teamLockKey(stateRoot, team.id), async () => {
				const { team: fresh, identity } = await requireFreshParticipant(ctx, stateRoot, team.id, caller.id);
				const task = requireTask(fresh, args.task_id);
				if (identity.kind === "captain" && task.assignee !== void 0 && task.assignee !== "captain" && !TERMINAL_TASK_STATUSES.includes(task.status) && !(args.status === "cancelled" && task.status === "pending" && (task.attempt ?? 0) === 0 && task.reassigning !== true)) throw new Error(`task ${task.id} is owned by member "${task.assignee}"; call metasteer_teams_reassign_task with assignee="captain" before takeover`);
				if (identity.kind === "member") {
					if (task.assignee !== identity.name) throw new Error(`task ${task.id} is assigned to "${task.assignee ?? "nobody"}", not you`);
					if (task.attemptId !== void 0 && (args.attempt_id === void 0 || args.attempt_id.trim() === "")) throw new Error(`missing attempt_id for task ${task.id}. Retry this update with attempt_id="${task.attemptId}" from your current assignment. This is a missing parameter, not a revoked attempt; do not restart the work or request reassignment.`);
					if (task.attemptId !== void 0 && args.attempt_id !== task.attemptId) throw new Error(`stale attempt for task ${task.id}: expected the current attempt_id; stop work and request fresh assignment`);
				}
				if (TERMINAL_TASK_STATUSES.includes(task.status)) {
					if (appendTaskEvidence(task, {
						...args,
						findings: parseFindings(args.findings),
						changedPaths: normalizeBlankOptionalTaskFields(args).changedPaths,
						acceptanceResults: parseAcceptanceResults(args.acceptanceResults),
						commandsRun: parseCommandResults(args.commandsRun)
					}, identity.name)) await writeTeam(stateRoot, fresh);
					return {
						evidence_count: task.supplementalEvidence?.length ?? 0,
						task_id: task.id,
						status: task.status,
						attempt: task.attempt ?? 0,
						...task.attemptId === void 0 ? {} : { attempt_id: task.attemptId },
						...task.output !== void 0 ? { output: task.output } : {}
					};
				}
				if (args.evidence_note?.trim()) throw new Error("evidence_note is for terminal tasks; record active work with output and structured evidence");
				const input = normalizeBlankOptionalTaskFields(args);
				const findings = parseFindings(args.findings);
				const acceptanceResults = parseAcceptanceResults(args.acceptanceResults);
				const commandsRun = parseCommandResults(args.commandsRun);
				const gate = evaluateQualityCompletion(task, {
					status: args.status,
					output: args.output,
					verdict: args.verdict,
					findings,
					changedPaths: input.changedPaths,
					acceptanceResults,
					commandsRun
				});
				if (!gate.ok) throw new Error(gate.error ?? "update_task rejected by quality gates");
				if (args.status !== void 0) {
					const transition = transitionError(task.status, args.status);
					if (transition !== void 0) throw new Error(transition);
					task.status = args.status;
				}
				if (args.output !== void 0) task.output = args.output;
				if (args.verdict !== void 0) task.verdict = args.verdict;
				if (findings !== void 0) task.findings = findings;
				if (input.changedPaths !== void 0) task.changedPaths = input.changedPaths;
				if (acceptanceResults !== void 0) task.acceptanceResults = acceptanceResults;
				if (commandsRun !== void 0) task.commandsRun = commandsRun;
				bindClosingVerdict(workspace, fresh, task);
				task.updatedAt = Date.now();
				const priorDependencies = new Map(fresh.tasks.map((item) => [item.id, [...item.dependencies]]));
				const followUp = task.status === "failed" && isQualityKind(taskKindOf(task)) ? applyQualityFollowUp(fresh, task, (paths) => snapshotWorkspacePaths(workspace, paths), (path) => workspacePathExists(workspace, path)) : void 0;
				let followUpSummary;
				if ((followUp?.created.length ?? 0) > 0) {
					const rewired = fresh.tasks.filter((item) => priorDependencies.has(item.id) && JSON.stringify(priorDependencies.get(item.id)) !== JSON.stringify(item.dependencies));
					followUpSummary = `Automatic quality follow-up for ${task.id}: ${followUp.created.map((item) => `${item.id} (${item.kind}, owner=${item.assignee ?? "unassigned"}, deps=${item.dependencies.join(",") || "none"})`).join("; ")}.${rewired.length ? ` Updated dependencies: ${rewired.map((item) => `${item.id} -> ${item.dependencies.join(",")}`).join("; ")}.` : ""} Use these tasks; do not create duplicate repair/review work.${followUp.excludedFindings === void 0 ? "" : ` Findings on default-excluded paths were not turned into a contract and stay with the user: ${followUp.excludedFindings.join(", ")}.`}`;
					followUpMessage = createMessage(CAPTAIN_KEY, CAPTAIN_KEY, followUpSummary);
				}
				if (followUp?.escalated === true) await appendMailbox(stateRoot, fresh.id, CAPTAIN_KEY, createMessage(CAPTAIN_KEY, CAPTAIN_KEY, `Quality-gate loop escalated after ${task.id} (${task.kind ?? "review"} verdict=${task.verdict}). Automatic repair/review stopped.${followUp.reason === void 0 ? "" : ` Reason: ${followUp.reason}.`}${followUp.excludedFindings === void 0 ? "" : ` Findings left for the user (default-excluded paths, not a member's to edit): ${followUp.excludedFindings.join(", ")}.`}`));
				await writeTeam(stateRoot, fresh);
				if (followUpMessage !== void 0) await appendMailbox(stateRoot, fresh.id, CAPTAIN_KEY, followUpMessage);
				appendTeamEvent(ctx, captainSessionOf(ctx, fresh.captainSessionId, caller.session), "metasteer-teams/task-updated", {
					teamId: fresh.id,
					taskId: task.id,
					status: task.status,
					...task.assignee !== void 0 ? { assignee: task.assignee } : {},
					...task.output !== void 0 ? { output: task.output } : {},
					...task.verdict === void 0 ? {} : { verdict: task.verdict },
					...task.round === void 0 ? {} : { round: task.round }
				});
				for (const created of followUp?.created ?? []) appendTeamEvent(ctx, captainSessionOf(ctx, fresh.captainSessionId, caller.session), "metasteer-teams/task-created", {
					teamId: fresh.id,
					taskId: created.id,
					subject: created.subject,
					dependencies: created.dependencies,
					...created.assignee === void 0 ? {} : { assignee: created.assignee },
					...created.kind === void 0 ? {} : { kind: created.kind },
					...created.round === void 0 ? {} : { round: created.round }
				});
				return {
					...followUpSummary === void 0 ? {} : { follow_up: followUpSummary },
					task_id: task.id,
					status: task.status,
					attempt: task.attempt ?? 0,
					...task.attemptId === void 0 ? {} : { attempt_id: task.attemptId },
					...task.output !== void 0 ? { output: task.output } : {}
				};
			});
			if (followUpMessage !== void 0) {
				const captain = nearestLiveLead(ctx, team);
				if (captain !== void 0 && steerCaptainReport(captain, "captain", followUpMessage.content, mailboxPrompt(team.id, "captain", [followUpMessage]))) await withTeamLock(teamLockKey(stateRoot, team.id), () => markMailboxDelivered(stateRoot, team.id, CAPTAIN_KEY, [followUpMessage.id]));
			}
			await scheduler.kickTeam(workspace, team.id, await liveLeadAnchorAgent(ctx, team, caller));
			return updated;
		}
	}));
	ctx.tools.register(defineTool({
		name: "metasteer_teams_amend_task",
		description: "Captain-only controlled contract amendment for one non-terminal quality task: replace a wrong objective/acceptance/verify/inScope/outOfScope when the original contract makes honest completion impossible (for example a verify command that cannot pass, or an inScope that forbids the file the objective names). The amendment is appended to the task's revisions ledger with previous values and the reason, and is rejected once a review/requirements task has passed judgment on this task. Members cannot amend contracts; the implementer re-reads the amended contract before its next quality gate. Lists are full replacements, not deltas.",
		parameters: {
			task_id: {
				type: "string",
				required: true,
				description: "Task whose contract is being amended."
			},
			reason: {
				type: "string",
				required: true,
				description: "Why the current contract is wrong; recorded in the revisions ledger."
			},
			objective: {
				type: "string",
				description: "Replacement objective."
			},
			acceptance: {
				type: "array",
				items: { type: "string" },
				description: "Replacement acceptance criteria (full list, not a delta)."
			},
			verify: {
				type: "array",
				items: { type: "string" },
				description: "Replacement verification commands (full list, not a delta)."
			},
			inScope: {
				type: "array",
				items: { type: "string" },
				description: "Replacement workspace-relative inScope paths (full list)."
			},
			outOfScope: {
				type: "array",
				items: { type: "string" },
				description: "Replacement workspace-relative outOfScope paths (full list)."
			}
		},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					task_id: {
						type: "string",
						required: true
					},
					status: {
						type: "string",
						required: true
					},
					revised_fields: {
						type: "string",
						required: true
					},
					revision_count: {
						type: "number",
						required: true
					},
					contract: {
						type: "string",
						required: true
					}
				}
			},
			render: (_args, value) => [{
				type: "text",
				text: `Task ${value.task_id} contract amended (${value.revised_fields}); ${value.revision_count} revision(s) on record, status ${value.status}. New contract: ${value.contract}`
			}]
		},
		async execute(args, exec) {
			const captain = requireCaptain(exec);
			const workspace = workspaceOf(captain);
			const stateRoot = stateRootOf(workspace, config);
			const team = await requireCaptainTeam(ctx, workspace, config, captain);
			const amended = await withTeamLock(teamLockKey(stateRoot, team.id), async () => {
				const fresh = await requireFreshCaptainTeam(ctx, stateRoot, team.id, captain.id);
				const task = requireTask(fresh, args.task_id);
				const result = amendTaskContract(fresh, task, normalizeBlankOptionalTaskFields({
					...args.objective === void 0 ? {} : { objective: args.objective },
					...args.acceptance === void 0 ? {} : { acceptance: args.acceptance },
					...args.verify === void 0 ? {} : { verify: args.verify },
					...args.inScope === void 0 ? {} : { inScope: args.inScope },
					...args.outOfScope === void 0 ? {} : { outOfScope: args.outOfScope }
				}), CAPTAIN_KEY, args.reason);
				if (!result.ok || result.task === void 0) throw new Error(result.error ?? "amend_task rejected by quality gates");
				Object.assign(task, result.task);
				task.updatedAt = Date.now();
				await writeTeam(stateRoot, fresh);
				return {
					taskId: task.id,
					status: task.status,
					fields: result.revision?.fields ?? [],
					revisionCount: task.revisions?.length ?? 0,
					contract: {
						...task.objective === void 0 ? {} : { objective: task.objective },
						...task.acceptance === void 0 ? {} : { acceptance: task.acceptance },
						...task.verify === void 0 ? {} : { verify: task.verify },
						...task.inScope === void 0 ? {} : { inScope: task.inScope },
						...task.outOfScope === void 0 ? {} : { outOfScope: task.outOfScope }
					}
				};
			});
			appendTeamEvent(ctx, captainSessionOf(ctx, team.captainSessionId, captain.session), "metasteer-teams/task-amended", {
				teamId: team.id,
				taskId: amended.taskId,
				fields: amended.fields,
				reason: args.reason
			});
			return {
				task_id: amended.taskId,
				status: amended.status,
				revised_fields: amended.fields.join(", "),
				revision_count: amended.revisionCount,
				contract: JSON.stringify(amended.contract)
			};
		}
	}));
	ctx.tools.register(defineTool({
		name: "metasteer_teams_send_message",
		description: "Send coordination or current-task guidance directly to the captain or a teammate. A running recipient receives it at the next model step; an idle recipient wakes. Messages are durably retained until read. Use task creation/reassignment for a new unit of work, not repeated status nudges.",
		parameters: {
			source_task_id: {
				type: "string",
				description: "Sender task, NOT the recipient task. Members include it with source_attempt_id. Captains sending guidance normally omit both source fields."
			},
			source_attempt_id: {
				type: "string",
				description: "Sender execution capability paired with source_task_id. Stale reports are rejected. Omit for ordinary captain guidance."
			},
			to: {
				type: "string",
				required: true,
				description: "Recipient: \"captain\" or a member name."
			},
			content: {
				type: "string",
				required: true,
				description: "The message text."
			},
			from: {
				type: "string",
				description: "Sender (defaults to the caller: the captain, or the calling member)."
			}
		},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					message_id: {
						type: "string",
						required: true
					},
					from: {
						type: "string",
						required: true
					},
					to: {
						type: "string",
						required: true
					},
					delivered: {
						type: "string",
						required: true,
						description: "live (accepted by the live captain), wake (member recipient woken), mailbox (durable inbox only), or duplicate (same message already retained)."
					}
				}
			},
			render: (args, value) => [{
				type: "text",
				text: `Message ${value.message_id} ${value.from} → ${value.to} delivered via ${value.delivered}.`
			}]
		},
		async execute(args, exec) {
			const caller = requireCaptain(exec);
			const workspace = workspaceOf(caller);
			const stateRoot = stateRootOf(workspace, config);
			const team = await requireParticipantTeam(ctx, workspace, config, caller);
			const to = args.to.trim();
			const prepared = await withTeamLock(teamLockKey(stateRoot, team.id), async () => {
				const { team: fresh, identity } = await requireFreshParticipant(ctx, stateRoot, team.id, caller.id);
				const from = identity.name;
				if (args.from !== void 0 && args.from !== from) throw new Error(`metasteer_teams_send_message: "from" must be your own identity ("${from}"), not "${args.from}"`);
				const sourceTaskId = args.source_task_id?.trim() || void 0;
				const sourceAttemptId = args.source_attempt_id?.trim() || void 0;
				if (sourceTaskId === void 0 !== (sourceAttemptId === void 0)) throw new Error("send_message requires source_task_id and source_attempt_id together");
				const source = sourceTaskId === void 0 ? identity.kind === "member" ? memberOpenTask(fresh, identity.name) ?? fresh.tasks.filter((item) => item.assignee === identity.name && item.attemptId !== void 0).sort((a, b) => b.updatedAt - a.updatedAt)[0] : void 0 : requireTask(fresh, sourceTaskId);
				if (sourceTaskId !== void 0 && (source?.assignee !== identity.name || source.attemptId !== sourceAttemptId)) throw new Error("stale or foreign source attempt; stop sending results from the revoked task");
				const sourceFields = source?.attemptId === void 0 ? {} : {
					sourceTaskId: source.id,
					sourceAttemptId: source.attemptId,
					sourceTaskStatus: source.status
				};
				const owned = to === "captain" ? void 0 : memberOpenTask(fresh, requireMember(fresh, to).name);
				const duplicate = (await readMailbox(stateRoot, fresh.id, to)).find((message) => message.from === from && message.content === args.content && message.taskId === owned?.id && message.attemptId === owned?.attemptId && message.sourceTaskId === sourceFields.sourceTaskId && message.sourceAttemptId === sourceFields.sourceAttemptId && message.sourceTaskStatus === sourceFields.sourceTaskStatus && isCurrentMail(fresh, message) && (message.attemptId !== void 0 || message.sourceAttemptId !== void 0 || message.readAt === void 0));
				if (duplicate !== void 0) return {
					kind: "duplicate",
					message: duplicate,
					from
				};
				if (to === "captain") {
					const message = {
						...createMessage(from, CAPTAIN_KEY, args.content),
						...sourceFields,
						deliveryClaimedAt: Date.now()
					};
					await appendMailbox(stateRoot, fresh.id, CAPTAIN_KEY, message);
					appendTeamEvent(ctx, captainSessionOf(ctx, fresh.captainSessionId, caller.session), "metasteer-teams/message-sent", {
						teamId: fresh.id,
						messageId: message.id,
						from,
						to: CAPTAIN_KEY,
						content: args.content,
						ts: message.ts
					});
					return {
						kind: "captain",
						fresh,
						identity,
						message,
						from
					};
				}
				if (fresh.halted === true) throw new Error(`team "${fresh.name}" is halted; call metasteer_teams_resume before waking a member`);
				const recipient = requireMember(fresh, to);
				const message = {
					...createMessage(from, recipient.name, args.content),
					...sourceFields,
					deliveryClaimedAt: Date.now(),
					...owned?.attemptId === void 0 ? {} : {
						taskId: owned.id,
						attemptId: owned.attemptId
					}
				};
				await appendMailbox(stateRoot, fresh.id, recipient.name, message);
				appendTeamEvent(ctx, captainSessionOf(ctx, fresh.captainSessionId, caller.session), "metasteer-teams/message-sent", {
					teamId: fresh.id,
					messageId: message.id,
					from,
					to: recipient.name,
					content: args.content,
					ts: message.ts
				});
				return {
					kind: "member",
					fresh,
					identity,
					message,
					from,
					recipient
				};
			});
			if (prepared.kind === "duplicate") return {
				message_id: prepared.message.id,
				from: prepared.from,
				to: prepared.message.to,
				delivered: "duplicate"
			};
			const captain = nearestLiveLead(ctx, prepared.fresh);
			if (prepared.kind === "captain") {
				let delivered = "mailbox";
				if (captain !== void 0 && prepared.identity.kind === "member") delivered = steerCaptainReport(captain, prepared.from, args.content, mailboxPrompt(prepared.fresh.id, "captain", [prepared.message])) ? "live" : "mailbox";
				if (delivered === "live") await withTeamLock(teamLockKey(stateRoot, prepared.fresh.id), () => markMailboxDelivered(stateRoot, prepared.fresh.id, CAPTAIN_KEY, [prepared.message.id]));
				else await withTeamLock(teamLockKey(stateRoot, prepared.fresh.id), () => releaseMailboxDelivery(stateRoot, prepared.fresh.id, CAPTAIN_KEY, [prepared.message.id]));
				return {
					message_id: prepared.message.id,
					from: prepared.from,
					to: CAPTAIN_KEY,
					delivered
				};
			}
			let delivered = "mailbox";
			if (captain !== void 0) {
				const text = mailboxPrompt(prepared.fresh.id, prepared.recipient.name, [prepared.message]);
				const accepted = await dispatchMember(captain, prepared.fresh.id, prepared.recipient.name, text, exec.signal, "steer", prepared.message.attemptId);
				delivered = accepted ? "wake" : "mailbox";
				if (accepted) await withTeamLock(teamLockKey(stateRoot, prepared.fresh.id), () => markMailboxDelivered(stateRoot, prepared.fresh.id, prepared.recipient.name, [prepared.message.id]));
			}
			if (delivered === "mailbox") await withTeamLock(teamLockKey(stateRoot, prepared.fresh.id), () => releaseMailboxDelivery(stateRoot, prepared.fresh.id, prepared.recipient.name, [prepared.message.id]));
			return {
				message_id: prepared.message.id,
				from: prepared.from,
				to: prepared.recipient.name,
				delivered
			};
		}
	}));
	ctx.tools.register(defineTool({
		name: "metasteer_teams_status",
		description: "Team snapshot: members with live activity, tasks with status/assignee/dependencies/output, plus orchestration analysis (health score, ready tasks, critical path, workload balance, parallel waves, suggested assignments, shared blackboard) and official Agent Teams bridge diagnostics. Captains also see every team mailbox; members see only their own inbox. Use after mailbox progress deliveries or for an explicit status request. After dispatch, end your turn while members work; do not repeatedly poll.",
		parameters: {},
		output: {
			schema: {
				type: "object",
				additionalProperties: true,
				properties: {}
			},
			render: (_args, value) => [{
				type: "text",
				text: renderStatus(value)
			}]
		},
		async execute(_args, exec) {
			const caller = requireCaptain(exec);
			const workspace = workspaceOf(caller);
			const stateRoot = stateRootOf(workspace, config);
			const located = await requireParticipantTeam(ctx, workspace, config, caller);
			if (await sessionLeadsTeamAsync(ctx, located, caller.id)) await scheduler.kickTeam(workspace, located.id, await memberOperationParent(ctx, located, caller));
			const { team, identity } = await withTeamLock(teamLockKey(stateRoot, located.id), () => requireFreshParticipant(ctx, stateRoot, located.id, caller.id));
			const activity = memberActivity(ctx, team.members.map((member) => member.id));
			const audit = auditTeamWorkspace(workspace, team);
			const orchestration = analyzeTeamOrchestration(team);
			const bridgeRecord = await readOfficialBridge(stateRoot, team.id).catch(() => void 0);
			const officialBridge = bridgeRecord === void 0 ? void 0 : {
				linked_tasks: Object.keys(bridgeRecord.tasks).length,
				pending_tasks: bridgeRecord.pendingTaskIds ?? [],
				conflicts: bridgeRecord.conflicts ?? 0,
				last_sync_at: bridgeRecord.lastSyncAt ?? null,
				sync_count: bridgeRecord.syncCount ?? 0,
				...bridgeRecord.lastError === void 0 ? {} : { last_error: bridgeRecord.lastError }
			};
			const members = team.members.filter((member) => member.status !== "removed").map((member) => ({
				name: member.name,
				role: member.role ?? "",
				provider: member.provider ?? "",
				model: member.model ?? "",
				reasoning_effort: member.reasoningEffort ?? "",
				tool_policy: member.toolPolicy ?? "",
				status: member.status,
				activity: member.id !== "" ? activity.get(member.id) ?? "unknown" : "unspawned",
				...member.spawnError === void 0 ? {} : { spawn_error: member.spawnError }
			}));
			const tasks = team.tasks.map((task) => ({
				id: task.id,
				subject: task.subject,
				status: task.status,
				assignee: task.assignee ?? "",
				dependencies: task.dependencies,
				attempt: task.attempt ?? 0,
				attempt_id: task.attemptId ?? "",
				reassigning: task.reassigning === true,
				kind: taskKindOf(task),
				...task.round === void 0 ? {} : { round: task.round },
				...task.verdict === void 0 ? {} : { verdict: task.verdict },
				...task.supplementalEvidence === void 0 ? {} : { supplemental_evidence: JSON.stringify(task.supplementalEvidence) },
				...task.findingSourceTaskIds === void 0 ? {} : { fixes: task.findingSourceTaskIds.join(",") },
				findings_open: (task.findings ?? []).filter((finding) => finding.resolved !== true).length,
				...task.profileSeedId === void 0 ? {} : { seed_id: task.profileSeedId },
				...task.output !== void 0 ? { output: task.output } : {}
			}));
			const mailboxWarnings = [];
			let mailboxWarningCount = 0;
			const reportMalformed = (agentKey) => (lineNumber) => {
				mailboxWarningCount += 1;
				if (mailboxWarnings.length < 10) mailboxWarnings.push(`${agentKey} mailbox line ${lineNumber}`);
			};
			const captainInbox = identity.kind === "captain" ? await readCurrentMailbox(stateRoot, team.id, CAPTAIN_KEY, reportMalformed(CAPTAIN_KEY)) : [];
			const ownInbox = identity.kind === "member" ? (await readCurrentMailbox(stateRoot, team.id, identity.name)).slice(0, 10) : [];
			const memberInboxes = {};
			const visibleMembers = identity.kind === "captain" ? members : members.filter((member) => member.name === identity.name);
			for (const member of visibleMembers) {
				const messages = await readCurrentMailbox(stateRoot, team.id, member.name, reportMalformed(member.name));
				if (messages.length > 0) memberInboxes[member.name] = {
					count: messages.length,
					latest: messages[messages.length - 1]?.content.slice(0, 200) ?? ""
				};
			}
			const coverage = buildCoverageMatrix([...new Set(team.tasks.flatMap((item) => item.coverageOf ?? []))], team.tasks).map((row) => ({
				goal_item: row.goal_item,
				task_ids: [...row.task_ids],
				status: row.status,
				...row.evidence === void 0 ? {} : { evidence: row.evidence }
			}));
			const deliveryCheck = canDeclareDelivery(team, audit);
			const delivery = {
				ok: deliveryCheck.ok,
				blockers: [...deliveryCheck.blockers],
				warnings: [...deliveryCheck.warnings]
			};
			const loop = describeQualityLoop(team, audit);
			const result = {
				team_id: team.id,
				team_name: team.name,
				description: team.description ?? "",
				phase: team.phase ?? "running",
				halted: loop.halted,
				escalated: loop.escalated,
				loop_state: loop.state,
				loop_summary: loop.summary,
				deliverable: loop.deliverable,
				coverage,
				delivery,
				...team.profile === void 0 ? {} : { profile: {
					name: team.profile.name,
					...team.profile.protocol === void 0 ? {} : { protocol: team.profile.protocol.slice(0, 240) },
					...team.profile.taskPlanning === void 0 ? {} : { task_planning: team.profile.taskPlanning }
				} },
				viewer: identity.name,
				members,
				tasks,
				captain_inbox: captainInbox.slice(0, 10).map((message) => ({
					from: message.from,
					content: mailboxContent(message),
					ts: message.ts
				})),
				member_inbox: ownInbox.map((message) => ({
					from: message.from,
					content: mailboxContent(message),
					ts: message.ts
				})),
				member_inboxes: memberInboxes,
				mailbox_warnings: mailboxWarnings,
				mailbox_warning_count: mailboxWarningCount,
				orchestration,
				...officialBridge === void 0 ? {} : { official_bridge: officialBridge }
			};
			const acknowledged = identity.kind === "captain" ? captainInbox.slice(0, 10).map((message) => message.id) : ownInbox.map((message) => message.id);
			if (acknowledged.length > 0) await withTeamLock(teamLockKey(stateRoot, team.id), () => acknowledgeMailbox(stateRoot, team.id, identity.kind === "captain" ? CAPTAIN_KEY : identity.name, acknowledged));
			return result;
		}
	}));
	ctx.tools.register(defineTool({
		name: "metasteer_teams_resume",
		description: "Explicitly resume a halted team. Requires a non-empty reason. Does not recreate cancelled tasks; only still-pending work is scheduled.",
		parameters: { reason: {
			type: "string",
			required: true,
			description: "Why the team is being resumed."
		} },
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					status: {
						type: "string",
						required: true
					},
					team_id: {
						type: "string",
						required: true
					},
					reason: {
						type: "string",
						required: true
					}
				}
			},
			render: (_args, value) => [{
				type: "text",
				text: value.status === "already_running" ? `Team ${value.team_id} is already running.` : `Team ${value.team_id} resumed (${value.reason}).`
			}]
		},
		async execute(args, exec) {
			const captain = requireCaptain(exec);
			const workspace = workspaceOf(captain);
			const stateRoot = stateRootOf(workspace, config);
			const team = await requireCaptainTeam(ctx, workspace, config, captain);
			const result = await withTeamLock(teamLockKey(stateRoot, team.id), async () => {
				const fresh = await requireFreshCaptainTeam(ctx, stateRoot, team.id, captain.id);
				const resumed = resumeTeamState(fresh, args.reason);
				if (resumed.status === "rejected") throw new Error(resumed.error ?? "resume rejected");
				if (resumed.status === "resumed") {
					fresh.halted = false;
					fresh.haltedAt = void 0;
					await writeTeam(stateRoot, fresh);
					appendTeamEvent(ctx, captainSessionOf(ctx, fresh.captainSessionId, captain.session), "metasteer-teams/team-resumed", {
						teamId: fresh.id,
						reason: args.reason
					});
				}
				return {
					status: resumed.status,
					team_id: fresh.id,
					reason: args.reason
				};
			});
			if (result.status === "resumed") await scheduler.kickTeam(workspace, team.id, await liveLeadAnchorAgent(ctx, team, captain));
			return result;
		}
	}));
	ctx.tools.register(defineTool({
		name: "metasteer_teams_delete",
		description: "End and archive your team: interrupts members and moves the current tasks and mailboxes out of active state for later inspection. Use when the work is done or explicitly abandoned. A same-name archive replaces its previous generation.",
		parameters: {},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					deleted: {
						type: "boolean",
						required: true
					},
					team_name: {
						type: "string",
						required: true
					}
				}
			},
			render: (args, value) => [{
				type: "text",
				text: `Team "${value.team_name}" ended and archived.`
			}]
		},
		async execute(_args, exec) {
			const captain = requireCaptain(exec);
			const workspace = workspaceOf(captain);
			const stateRoot = stateRootOf(workspace, config);
			const team = await requireCaptainTeam(ctx, workspace, config, captain);
			const members = await withTeamLock(teamLockKey(stateRoot, team.id), async () => {
				const fresh = await requireFreshCaptainTeam(ctx, stateRoot, team.id, captain.id);
				const roster = fresh.members.map((member) => ({ ...member }));
				for (const member of fresh.members) {
					await discardMailboxMessages(stateRoot, fresh.id, member.name, (await readUnreadMailbox(stateRoot, fresh.id, member.name)).map((message) => message.id));
					if (member.status === "removed") continue;
					member.status = "removed";
					for (const task of fresh.tasks) if (task.assignee === member.name && !TERMINAL_TASK_STATUSES.includes(task.status)) invalidateTaskAttempt(task);
				}
				await writeTeam(stateRoot, fresh);
				return roster;
			});
			await recordRetiredMemberIds(stateRoot, members.map((member) => member.id));
			await stopTeamMemberActivations(ctx, await memberOperationParent(ctx, team, captain), members, exec.signal);
			await withTeamLock(teamLockKey(stateRoot, team.id), async () => {
				const fresh = await requireFreshCaptainTeam(ctx, stateRoot, team.id, captain.id);
				appendTeamEvent(ctx, captainSessionOf(ctx, fresh.captainSessionId, captain.session), "metasteer-teams/team-deleted", { teamId: fresh.id });
				await archiveTeamDir(stateRoot, fresh.id);
			});
			return {
				deleted: true,
				team_name: team.name
			};
		}
	}));
	const memberSelections = installMemberSelectionRuntime(ctx, config.stateDir, (workspace, teamId, memberName) => scheduler.kickMember(workspace, teamId, memberName));
	return {
		isPendingMember: memberSelections.isPendingMember,
		updateStagedPlan,
		updateStagedPlanBatch,
		approveStagedTeam,
		continueStagedPlanning,
		discardStagedTeam
	};
}
async function initializeProfileTeam(input) {
	const inlinePlan = input.inlinePlan === void 0 ? void 0 : {
		...input.inlinePlan,
		members: input.inlinePlan.members.map((member) => ({
			...member,
			role: trimmedOptional(member.role),
			provider: trimmedOptional(member.provider),
			model: trimmedOptional(member.model),
			reasoning_effort: trimmedOptional(member.reasoning_effort),
			tool_policy: trimmedOptional(member.tool_policy)
		}))
	};
	const profile = resolveTeamProfile(inlinePlan === void 0 ? input.config.profiles : { [input.profileName]: inlinePlan }, input.profileName, input.config.maxMembers);
	const selections = [];
	for (const template of profile.members) selections.push(await resolveMemberLlmSelection(input.ctx, input.captain, {
		provider: template.provider,
		model: template.model,
		defaultModel: input.config.memberModel,
		defaultProvider: input.config.memberLlmProvider,
		reasoningEffort: template.reasoningEffort,
		fallback: template.fallback ?? profile.fallback ?? input.config.fallback
	}, input.exec.signal));
	await validateMemberLlmSelections(input.ctx, selections, input.exec.signal);
	const now = Date.now();
	const seedToActual = new Map(profile.tasks.map((template, index) => [template.id, `t${index + 1}`]));
	const draft = {
		name: input.teamName,
		id: input.teamId,
		description: input.description,
		profile: {
			name: profile.name,
			...profile.description === void 0 ? {} : { description: profile.description },
			...profile.protocol === void 0 ? {} : { protocol: profile.protocol },
			...profile.executionPrompt === void 0 ? {} : { executionPrompt: profile.executionPrompt },
			...profile.fallback === void 0 ? {} : { fallback: profile.fallback },
			taskPlanning: profile.taskPlanning,
			...profile.reviewPolicy === void 0 ? {} : { reviewPolicy: profile.reviewPolicy }
		},
		...profile.reviewPolicy === void 0 ? {} : { reviewPolicy: profile.reviewPolicy },
		captainSessionId: input.captain.id,
		createdAt: now,
		...input.staged ? {
			phase: "staged",
			planReviewState: "awaiting_review"
		} : {},
		members: profile.members.map((template, index) => {
			const selection = selections[index];
			const toolSelection = memberToolSelection(input.config, input.captain, template.toolPolicy);
			return {
				id: "",
				name: template.name,
				role: template.role,
				provider: selection.provider,
				model: selection.model,
				reasoningEffort: selection.reasoningEffort,
				executionPrompt: template.executionPrompt ?? profile.executionPrompt ?? input.config.executionPrompt,
				...selection.fallback === void 0 ? {} : { fallback: selection.fallback },
				...toolSelection,
				joinedAt: now,
				status: "idle"
			};
		}),
		tasks: profile.tasks.map((template, index) => ({
			id: `t${index + 1}`,
			profileSeedId: template.id,
			subject: template.subject,
			description: template.description,
			status: "pending",
			assignee: template.assignee,
			dependencies: template.dependencies.map((dependency) => seedToActual.get(dependency) ?? dependency),
			attempt: 0,
			createdAt: now,
			updatedAt: now
		})),
		taskSeq: profile.tasks.length
	};
	if (input.inlinePlan !== void 0) delete draft.profile;
	await createTeamDir(input.stateRoot, draft);
	return {
		committed: true,
		state: draft
	};
}
function parseFindings(value) {
	if (value === void 0) return void 0;
	if (!Array.isArray(value)) throw new Error("findings must be an array");
	return value.map((item, index) => {
		if (typeof item !== "object" || item === null || Array.isArray(item)) throw new Error(`findings[${index}] must be an object`);
		const raw = item;
		if (typeof raw["id"] !== "string" || raw["id"].trim() === "") throw new Error(`findings[${index}].id is required`);
		if (raw["severity"] !== "low" && raw["severity"] !== "medium" && raw["severity"] !== "high" && raw["severity"] !== "blocker") throw new Error(`findings[${index}].severity is invalid`);
		if (typeof raw["problem"] !== "string" || raw["problem"].trim() === "") throw new Error(`findings[${index}].problem is required`);
		if (typeof raw["requiredFix"] !== "string" || raw["requiredFix"].trim() === "") throw new Error(`findings[${index}].requiredFix is required`);
		return {
			id: raw["id"].trim(),
			severity: raw["severity"],
			problem: raw["problem"],
			requiredFix: raw["requiredFix"],
			...typeof raw["file"] === "string" && raw["file"].trim() !== "" ? { file: raw["file"] } : {},
			...isValidFindingLine(raw["line"]) ? { line: raw["line"] } : {},
			...typeof raw["resolved"] === "boolean" ? { resolved: raw["resolved"] } : {}
		};
	});
}
function parseAcceptanceResults(value) {
	if (value === void 0) return void 0;
	if (!Array.isArray(value)) throw new Error("acceptanceResults must be an array");
	return value.map((item, index) => {
		if (typeof item !== "object" || item === null || Array.isArray(item)) throw new Error(`acceptanceResults[${index}] must be an object`);
		const raw = item;
		if (typeof raw["criterion"] !== "string" || raw["criterion"].trim() === "") throw new Error(`acceptanceResults[${index}].criterion is required`);
		if (raw["status"] !== "passed" && raw["status"] !== "failed") throw new Error(`acceptanceResults[${index}].status must be passed or failed`);
		return {
			criterion: raw["criterion"],
			status: raw["status"],
			...typeof raw["evidence"] === "string" ? { evidence: raw["evidence"] } : {}
		};
	});
}
function parseCommandResults(value) {
	if (value === void 0) return void 0;
	if (!Array.isArray(value)) throw new Error("commandsRun must be an array");
	return value.map((item, index) => {
		if (typeof item !== "object" || item === null || Array.isArray(item)) throw new Error(`commandsRun[${index}] must be an object`);
		const raw = item;
		if (typeof raw["command"] !== "string" || raw["command"].trim() === "") throw new Error(`commandsRun[${index}].command is required`);
		if (raw["status"] !== "passed" && raw["status"] !== "failed") throw new Error(`commandsRun[${index}].status must be passed or failed`);
		return {
			command: raw["command"],
			status: raw["status"],
			...typeof raw["exitCode"] === "number" ? { exitCode: raw["exitCode"] } : {},
			...typeof raw["evidence"] === "string" ? { evidence: raw["evidence"] } : {}
		};
	});
}
function applyQualityFollowUp(team, closed, snapshotPaths, pathExists) {
	const planned = planQualityFollowUp(team, closed, pathExists === void 0 ? {} : { pathExists });
	if (planned.escalated === true) team.escalated = true;
	const created = [];
	const existing = [...team.tasks];
	const now = Date.now();
	const idBySubject = /* @__PURE__ */ new Map();
	for (const draft of planned.created) {
		team.taskSeq += 1;
		const id = `t${team.taskSeq}`;
		if (draft.id !== void 0) idBySubject.set(draft.id, id);
		if (draft.subject !== void 0) idBySubject.set(draft.subject, id);
		const dependencies = (draft.dependencies ?? []).map((dependency) => {
			if (team.tasks.some((item) => item.id === dependency)) return dependency;
			return idBySubject.get(dependency) ?? dependency;
		});
		const contractSnapshot = draft.contractPaths === void 0 || draft.contractPaths.length === 0 || snapshotPaths === void 0 ? void 0 : snapshotPaths(draft.contractPaths);
		const next = {
			id,
			subject: draft.subject ?? `${draft.kind}-round-${draft.round ?? 1}`,
			status: "pending",
			assignee: draft.assignee,
			dependencies,
			attempt: 0,
			createdAt: now,
			updatedAt: now,
			kind: draft.kind,
			...draft.description === void 0 ? {} : { description: draft.description },
			...draft.round === void 0 ? {} : { round: draft.round },
			...draft.objective === void 0 ? {} : { objective: draft.objective },
			...draft.inScope === void 0 ? {} : { inScope: draft.inScope },
			...draft.outOfScope === void 0 ? {} : { outOfScope: draft.outOfScope },
			...draft.acceptance === void 0 ? {} : { acceptance: draft.acceptance },
			...draft.verify === void 0 ? {} : { verify: draft.verify },
			...draft.sourceTaskId === void 0 ? {} : { sourceTaskId: draft.sourceTaskId },
			...draft.sourceFindingIds === void 0 ? {} : { sourceFindingIds: draft.sourceFindingIds },
			...draft.findingSourceTaskIds === void 0 ? {} : { findingSourceTaskIds: draft.findingSourceTaskIds },
			...draft.reviewedTaskId === void 0 ? {} : { reviewedTaskId: idBySubject.get(draft.reviewedTaskId) ?? draft.reviewedTaskId },
			...contractSnapshot === void 0 ? {} : { contractSnapshot }
		};
		team.tasks.push(next);
		created.push(next);
	}
	const replacement = created.at(-1);
	if (replacement !== void 0) for (const task of existing) {
		if (task.status !== "pending" || !task.dependencies.includes(closed.id)) continue;
		task.dependencies = task.dependencies.map((dependency) => dependency === closed.id ? replacement.id : dependency);
		task.updatedAt = now;
	}
	return {
		created,
		escalated: planned.escalated === true,
		...planned.reason === void 0 ? {} : { reason: planned.reason },
		...planned.excludedFindings === void 0 ? {} : { excludedFindings: planned.excludedFindings }
	};
}
/** Build the `memberRuntime` config handed to member helpers. */
function memberRuntime(config) {
	return {
		provider: config.memberProvider,
		maxDepth: config.memberMaxDepth,
		executionPrompt: config.executionPrompt,
		fallback: config.fallback
	};
}
/** Render the status snapshot as compact text for the model. */
function renderStatus(value) {
	const team = value;
	const flags = [
		team.halted ? "halted" : void 0,
		team.escalated ? "escalated" : void 0,
		team.deliverable ? "deliverable" : void 0,
		team.loop_state && team.loop_state !== "running" && team.loop_state !== "halted" && team.loop_state !== "escalated" ? team.loop_state : void 0
	].filter((item) => item !== void 0);
	const lines = [
		`Team "${team.team_name}"${team.description ? ` — ${team.description}` : ""}${flags.length > 0 ? ` [${flags.join(", ")}]` : ""}`,
		...team.profile === void 0 ? [] : [`Profile: ${team.profile.name}${team.profile.task_planning ? ` [${team.profile.task_planning}]` : ""}${team.profile.protocol ? ` — ${team.profile.protocol}` : ""}`],
		...team.loop_summary ? [`Loop: ${team.loop_state ?? ""} — ${team.loop_summary}`.replace(/^Loop:  — /u, "Loop: ")] : [],
		...team.orchestration === void 0 ? [] : renderOrchestration(team.orchestration),
		...team.official_bridge === void 0 ? [] : [`Official bridge: ${team.official_bridge.linked_tasks} linked · ${team.official_bridge.pending_tasks.length} pending · ${team.official_bridge.conflicts} conflicts · sync #${team.official_bridge.sync_count}${team.official_bridge.last_error === void 0 ? "" : ` · last error: ${team.official_bridge.last_error.slice(0, 160)}`}`],
		`Viewing as: ${team.viewer}`,
		`Members (${team.members.length}):`,
		...team.members.map((member) => {
			const route = member.provider && member.model ? ` · ${member.provider}/${member.model}` : "";
			const effort = member.reasoning_effort ? ` · reasoning ${member.reasoning_effort}` : "";
			const failure = member.spawn_error === void 0 ? "" : `\n      start failed: ${member.spawn_error.slice(0, 400)}`;
			const policy = member.tool_policy ? ` · policy ${member.tool_policy}` : "";
			return `  - ${member.name} [${member.role}] ${member.status}/${member.activity}${route}${effort}${policy}${failure}`;
		}),
		`Tasks (${team.tasks.length}):`,
		...team.tasks.map((task) => {
			const deps = task.dependencies.length > 0 ? ` (deps: ${task.dependencies.join(",")})` : "";
			const output = task.output !== void 0 ? `\n      output: ${task.output.slice(0, 300)}` : "";
			const evidence = task.supplemental_evidence ? `\n      Supplemental observations (original verdict unchanged): ${task.supplemental_evidence}` : "";
			const handoff = task.reassigning ? " (reassigning)" : "";
			const seed = task.seed_id === void 0 || task.seed_id === "" ? "" : ` seed ${task.seed_id}`;
			const kind = task.kind ? ` ${task.kind}` : "";
			const round = task.round === void 0 ? "" : ` r${task.round}`;
			const verdict = task.verdict === void 0 ? "" : ` verdict ${task.verdict}`;
			const fixes = task.fixes === void 0 ? "" : ` fixes ${task.fixes}`;
			return `  - ${task.id} [${task.status}]${kind}${round}${verdict}${fixes} attempt ${task.attempt}${handoff}${seed} ${task.subject} → ${task.assignee || "unassigned"}${deps}${output}${evidence}`;
		}),
		...team.coverage === void 0 || team.coverage.length === 0 ? [] : ["Coverage:", ...team.coverage.map((row) => `  - ${row.goal_item}: ${row.status} (${row.task_ids.join(",") || "none"})`)],
		...team.delivery === void 0 ? [] : [`Delivery: ${team.delivery.ok ? "ok" : `blocked (${team.delivery.blockers.join("; ")})`}`],
		...(team.delivery?.warnings ?? []).length === 0 ? [] : ["Gate warnings (delivery is not blocked, but these recorded verdicts or generated work orders no longer describe the current bytes):", ...(team.delivery?.warnings ?? []).map((warning) => `  - ${warning}`)],
		`Captain inbox (${team.captain_inbox.length}):`,
		...team.captain_inbox.map((message) => `  - [${message.from}] ${message.content}`),
		...(team.member_inbox ?? []).map((message) => `  - [${message.from}] ${message.content}`)
	];
	for (const [name, inbox] of Object.entries(team.member_inboxes)) lines.push(`Member inbox ${name} (${inbox.count}): latest — ${inbox.latest.slice(0, 120)}`);
	if (team.mailbox_warning_count > 0) lines.push(`Mailbox warnings (${team.mailbox_warning_count}; malformed lines were skipped; showing up to 10):`, ...team.mailbox_warnings.map((warning) => `  - ${warning}`));
	return lines.join("\n");
}
//#endregion
//#region src/integrations/metasteer-teams/command.ts
const AGENT_TEAMS_COMMAND = "metasteer-teams";
const PROFILE_COMMAND_PREFIX = `${AGENT_TEAMS_COMMAND}-`;
const GESTURE = /^\/metasteer-teams(?=$|[\t\n\r ])/u;
/**
* Convert a configured profile key into a stable, closed-namespace command
* suffix. Only lowercase ASCII letters, digits and dashes are representable;
* this deliberately prevents accidental command aliases for ambiguous profile
* names such as `foo bar`, `foo_bar`, or non-ASCII keys.
*/
function profileCommandName(profileName) {
	const normalized = profileName.trim().toLowerCase();
	if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(normalized)) return void 0;
	return `${PROFILE_COMMAND_PREFIX}${normalized}`;
}
/** Resolve a profile command only when it maps uniquely to a live profile. */
function profileForCommand(commandName, profiles) {
	const matches = Object.keys(profiles).filter((profileName) => profileCommandName(profileName) === commandName);
	return matches.length === 1 ? matches[0] : void 0;
}
/** Parse either the generic command or one generated profile alias. */
function parseCommandText(text, profiles) {
	const trimmed = text.trimStart();
	if (GESTURE.test(trimmed)) return parseProfileInvocation(trimmed.slice(16).trim());
	if (!trimmed.startsWith(`/${PROFILE_COMMAND_PREFIX}`)) return void 0;
	const tokenEnd = trimmed.search(/[\t\n\r ]/u);
	const profile = profileForCommand(trimmed.slice(1, tokenEnd === -1 ? void 0 : tokenEnd), profiles);
	if (profile === void 0) return void 0;
	return {
		profile,
		goal: (tokenEnd === -1 ? "" : trimmed.slice(tokenEnd)).trim()
	};
}
function invokedMetasteerTeamsInvocation(messages, getProfiles = () => ({})) {
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index];
		if (message === void 0 || message.source.kind !== "user") continue;
		for (const block of message.content) {
			if (block.type !== "text") continue;
			const invocation = parseCommandText(block.text, getProfiles());
			if (invocation !== void 0) return invocation;
		}
	}
}
function buildActivationDirective(goal, profile, taskPlanning = "seed") {
	const lines = ["The user invoked an MetasteerTeams slash command. Follow the MetasteerTeams protocol already in your system instructions. Inspect existing team state with metasteer_teams_status when needed.", "Respect the current team state. Continue an existing plan or team without recreating it. Only when no current team exists, call metasteer_teams_create with approval=\"required\". Build the complete staged roster and DAG, then stop and ask the user to review the Web plan. Do not approve or start it in this same turn."];
	if (profile !== void 0) {
		lines.push(`Use profile="${profile}" when creating a new team.`);
		if (taskPlanning === "captain") lines.push("This profile supplies the roster and guardrails. After create, do not recreate members.", "Derive the smallest useful task graph from the goal while the team is staged; do not ask the user whether to split, merge, serialize, or parallelize.", "Independent supplemental work must become separate ready tasks so idle members can run in parallel. Add dependencies only for genuine prerequisites and later synthesis.");
		else lines.push("Do not recreate the same members or seed tasks manually.");
	}
	lines.push(goal === "" ? "The goal was not given — ask the user what the team should accomplish." : `Goal: ${goal}`);
	return lines.join("\n");
}
function registerMetasteerTeamsCommand(ctx, getProfiles = () => ({})) {
	ctx.effect(() => {
		const dispose = [];
		dispose.push(ctx.commands.register({
			name: AGENT_TEAMS_COMMAND,
			description: "run a goal with a multi-agent team (you become the captain)",
			input: { hint: "[--profile <name>] <goal>" },
			handler(invocation) {
				let parsed;
				try {
					parsed = parseProfileInvocation(invocation.rawInput.trim());
				} catch (error) {
					return {
						kind: "error",
						text: String(error)
					};
				}
				if (parsed.profile !== void 0 && !Object.keys(getProfiles()).some((key) => key.trim() === parsed.profile)) return {
					kind: "error",
					text: `unknown MetasteerTeams profile "${parsed.profile}"`
				};
				if (parsed.profile === void 0 && parsed.goal === "") return {
					kind: "error",
					text: `Usage: /${AGENT_TEAMS_COMMAND} [--profile <name>] <goal>`
				};
				invocation.agent.followup(createUserMessage({
					content: [{
						type: "text",
						text: `/${AGENT_TEAMS_COMMAND}${invocation.rawInput}`
					}],
					source: { kind: "user" }
				}));
				return {
					kind: "success",
					text: `MetasteerTeams activated${parsed.profile === void 0 ? "" : ` with profile ${parsed.profile}`} — the captain will assemble the team.`
				};
			}
		}));
		for (const profileName of Object.keys(getProfiles())) {
			const commandName = profileCommandName(profileName);
			if (commandName === void 0) continue;
			dispose.push(ctx.commands.register({
				name: commandName,
				description: `run a goal with the MetasteerTeams ${profileName} profile`,
				input: { hint: "<goal>" },
				handler(invocation) {
					const profile = profileForCommand(commandName, getProfiles());
					if (profile === void 0) return {
						kind: "error",
						text: `MetasteerTeams profile command "/${commandName}" is unavailable`
					};
					invocation.agent.followup(createUserMessage({
						content: [{
							type: "text",
							text: `/${commandName}${invocation.rawInput}`
						}],
						source: { kind: "user" }
					}));
					return {
						kind: "success",
						text: `MetasteerTeams activated with profile ${profile} — the captain will assemble the team.`
					};
				}
			}));
		}
		return () => {
			for (const unregister of dispose.reverse()) unregister();
		};
	}, "metasteer-teams: slash commands");
}
function installMetasteerTeamsGestureBoundary(ctx, getProfiles = () => ({})) {
	ctx.on("agent/pre-step", async ({ agent, messages, signal }, next) => {
		const decision = await next();
		if (decision.kind === "reject") return decision;
		const observed = observedSessionFormatVersion(agent);
		let invocation;
		try {
			invocation = invokedMetasteerTeamsInvocation(messages, getProfiles);
		} catch (error) {
			return {
				kind: "enter",
				messages: [...decision.messages, createUserMessage({
					content: [{
						type: "text",
						text: `MetasteerTeams profile parsing failed: ${String(error)}`
					}],
					source: metasteerTeamsSource({ kind: "metasteer-teams-command" }, observed)
				})]
			};
		}
		if (invocation === void 0) return decision;
		signal.throwIfAborted();
		const profiles = getProfiles();
		const matched = invocation.profile === void 0 ? void 0 : Object.entries(profiles).find(([key]) => key.trim() === invocation.profile);
		const text = !(invocation.profile === void 0 || matched !== void 0) ? `MetasteerTeams profile "${invocation.profile}" does not exist. Available profiles: ${Object.keys(profiles).join(", ") || "(none)"}. Do not create a team.` : buildActivationDirective(invocation.goal, invocation.profile, resolveProfileTaskPlanning(matched?.[1]));
		return {
			kind: "enter",
			messages: [...decision.messages, createUserMessage({
				content: [{
					type: "text",
					text
				}],
				source: metasteerTeamsSource({
					kind: "metasteer-teams-command",
					...invocation.goal === "" ? {} : { goal: invocation.goal },
					...invocation.profile === void 0 ? {} : { profile: invocation.profile }
				}, observed)
			})]
		};
	});
}
//#endregion
//#region src/integrations/metasteer-teams/snapshot.ts
/** The current task of a member: its first unfinished owned task. */
function currentTaskOf(memberName, tasks) {
	for (const task of tasks) if (task.status === "in_progress" && task.assignee === memberName) return task.id;
	return "";
}
/** Compact `provider/model` route for the activity panel, or just the model. */
function memberModelRoute(member) {
	if (member === void 0) return "";
	const provider = member.provider?.trim() ?? "";
	const model = member.model?.trim() ?? "";
	if (provider !== "" && model !== "") return `${provider}/${model}`;
	return model;
}
/**
* Assemble one team snapshot from its durable files plus live activity.
* @param ctx - the plugin context (injects `subagents`, used for activity).
* @param stateRoot - resolved absolute state root of the owning workspace.
* @param workspace - display name of the owning workspace.
* @param state - the durable team record.
* @returns the panel snapshot.
*/
async function assembleTeamSnapshot(ctx, stateRoot, workspace, state, options = {}) {
	const tasks = state.tasks;
	const depths = taskDepthsById(tasks);
	const roster = options.includeRemoved === true ? state.members : state.members.filter((member) => member.status !== "removed");
	const activity = options.historic === true ? /* @__PURE__ */ new Map() : memberActivity(ctx, roster.map((member) => member.id));
	const unreadByMember = /* @__PURE__ */ new Map();
	for (const member of roster) try {
		unreadByMember.set(member.name, (await readUnreadMailbox(stateRoot, state.id, member.name)).length);
	} catch (error) {
		ctx.logger.warn(`metasteer-teams: mailbox read failed for ${member.name}: ${String(error)}`);
		unreadByMember.set(member.name, 0);
	}
	const members = roster.map((member) => {
		const owned = tasks.filter((task) => task.assignee === member.name);
		const done = owned.filter((task) => task.status === "completed").length;
		return {
			id: member.id,
			name: member.name,
			role: member.role ?? "",
			provider: member.provider?.trim() ?? "",
			model: member.model?.trim() ?? "",
			reasoningEffort: member.reasoningEffort?.trim() ?? "",
			executionPrompt: member.executionPrompt ?? "",
			status: member.status,
			activity: options.historic === true ? "idle" : member.id !== "" ? activity.get(member.id) === "running" ? "working" : activity.get(member.id) === "idle" || activity.get(member.id) === "ready" ? "idle" : "unknown" : "idle",
			progress: owned.length === 0 ? 0 : Math.round(done / owned.length * 100),
			done,
			total: owned.length,
			currentTask: currentTaskOf(member.name, tasks),
			unread: unreadByMember.get(member.name) ?? 0
		};
	});
	const captainInbox = await readUnreadMailbox(stateRoot, state.id, CAPTAIN_KEY);
	const audit = options.workspacePath === void 0 ? void 0 : auditTeamWorkspace(options.workspacePath, state);
	const deliveryCheck = audit === void 0 ? canDeclareDelivery(state) : canDeclareDelivery(state, audit);
	const loop = audit === void 0 ? describeQualityLoop(state) : describeQualityLoop(state, audit);
	const staleById = /* @__PURE__ */ new Map();
	if (audit !== void 0) for (const note of verdictAuditNotes(state, audit)) staleById.set(note.taskId, [...staleById.get(note.taskId) ?? [], note.message]);
	return {
		workspace,
		teamId: state.id,
		name: state.name,
		...state.description !== void 0 ? { description: state.description } : {},
		captainSessionId: state.captainSessionId,
		phase: state.phase ?? "running",
		...state.phase === "staged" ? { planReviewState: state.planReviewState ?? "awaiting_review" } : {},
		...state.halted === true ? { halted: true } : {},
		...audit === void 0 ? {} : {
			loopState: loop.state,
			deliverable: loop.deliverable,
			delivery: {
				ok: deliveryCheck.ok,
				blockers: [...deliveryCheck.blockers],
				warnings: [...deliveryCheck.warnings]
			}
		},
		members,
		tasks: tasks.map((task) => ({
			id: task.id,
			subject: task.subject,
			description: task.description ?? "",
			status: task.status,
			state: taskVisualState(task.status, task.dependencies, tasks),
			assignee: task.assignee ?? "",
			model: memberModelRoute(roster.find((member) => member.name === task.assignee)),
			dependencies: task.dependencies,
			depth: depths.get(task.id) ?? 0,
			...task.kind === void 0 ? {} : { kind: task.kind },
			...task.round === void 0 ? {} : { round: task.round },
			...task.verdict === void 0 ? {} : { verdict: task.verdict },
			...staleById.get(task.id) === void 0 ? {} : { verdictStale: staleById.get(task.id).join("; ") },
			updatedAt: task.updatedAt
		})),
		messageCount: captainInbox.length + members.reduce((count, member) => count + member.unread, 0),
		captainInbox: captainInbox.slice(-5).map((message) => ({
			from: message.from,
			content: message.content
		}))
	};
}
/**
* Collect every team under the given workspace state roots.
* @param ctx - the plugin context.
* @param roots - `{ workspace, stateRoot }` pairs (resolved absolute roots).
* @returns the snapshots in stable order (workspace, then team id).
*/
async function collectTeamsActivity(ctx, roots) {
	const snapshots = [];
	for (const root of roots) {
		let entries;
		try {
			entries = await readdir(root.stateRoot, { withFileTypes: true });
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "ENOENT") continue;
			throw error;
		}
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			try {
				const state = await readTeam(root.stateRoot, entry.name);
				if (state === void 0) continue;
				snapshots.push(await assembleTeamSnapshot(ctx, root.stateRoot, root.workspace, state, { ...root.workspacePath === void 0 ? {} : { workspacePath: root.workspacePath } }));
			} catch {
				ctx.logger.warn(`metasteer-teams: skipped unreadable team state "${entry.name}" in workspace "${root.workspace}"`);
			}
		}
	}
	return snapshots;
}
/**
* Collect every archived team under the given workspace state roots (the
* `archive/` subdirectory of each state root). Used by the historic panel
* path to restore full team detail after deletion.
* @param ctx - the plugin context.
* @param roots - `{ workspace, stateRoot }` pairs.
* @returns the archived snapshots in stable order.
*/
async function collectArchivedTeamsActivity(ctx, roots) {
	const snapshots = [];
	for (const root of roots) for (const teamId of await listArchivedTeamIds(root.stateRoot)) try {
		const state = await readArchivedTeam(root.stateRoot, teamId);
		if (state === void 0) continue;
		snapshots.push(await assembleTeamSnapshot(ctx, join(root.stateRoot, "archive"), root.workspace, state, {
			includeRemoved: true,
			historic: true
		}));
	} catch {
		ctx.logger.warn(`metasteer-teams: skipped unreadable archived team "${teamId}" in workspace "${root.workspace}"`);
	}
	return snapshots;
}
//#endregion
//#region src/integrations/metasteer-teams/capabilities.ts
/** Stable, agent-scoped presentation. Business authority stays in the tools. */
const TEAM_ACTIVATION_PROMPT = "MetasteerTeams (Agent Teams) provides multi-agent team collaboration. Apply these rules when the user requests it (including /metasteer-teams) or when continuing an existing team. Mentioning, quoting, discussing, or declining MetasteerTeams alone is not a request to start work.";
const TEAM_MEMBER_PROMPT = "You are an MetasteerTeams member. Follow your assigned member persona and task contract. Use metasteer_teams_claim_task, metasteer_teams_update_task, metasteer_teams_send_message and metasteer_teams_status for your own work. Include the current attempt_id in updates; report completion or failure to the captain. Do not create, approve, edit or resume a team. If your durable membership is unavailable, report that to the parent instead of creating a replacement.";
function stateRoot(agent, config) {
	return join(agent.session.header.cwd ?? process.cwd(), config.stateDir);
}
/** Synchronous startup/HMR hydration must finish before the first assembly. */
function currentTeam(ctx, agent, config) {
	const lead = leadIdentityOf(ctx, agent.session);
	const root = stateRoot(agent, config);
	let entries;
	try {
		entries = readdirSync(root, { withFileTypes: true });
	} catch (error) {
		if (error.code === "ENOENT") return void 0;
		throw error;
	}
	let found;
	for (const entry of entries) {
		if (!entry.isDirectory() || entry.name === "archive") continue;
		const team = readTeamSync(root, entry.name);
		if (team === void 0 || !teamLeadMatch(team, lead) && !team.members.some((member) => member.id === agent.id)) continue;
		if (found !== void 0) throw new Error("ambiguous MetasteerTeams membership");
		found = team;
	}
	return found;
}
/** Call once, after all business definitions have registered. Never per member. */
function installTeamCapabilities(ctx, config) {
	const states = /* @__PURE__ */ new WeakMap();
	const active = /* @__PURE__ */ new Set();
	let mounted = true;
	const captainPrompt = `${TEAM_ACTIVATION_PROMPT}\n\n${config.captainPrompt()}`;
	function attach(agent) {
		const prior = states.get(agent);
		if (prior !== void 0) return prior;
		if (!mounted) throw new Error("MetasteerTeams capability provider is disposed");
		let member = config.isPendingMember(agent);
		try {
			member ||= readRetiredMemberIdsSync(stateRoot(agent, config)).has(agent.id);
			const team = currentTeam(ctx, agent, config);
			member ||= team !== void 0 && !teamLeadMatch(team, leadIdentityOf(ctx, agent.session));
		} catch (error) {
			ctx.logger.warn(`metasteer-teams: capability hydration failed: ${String(error)}`);
		}
		const state = {
			member,
			dispose: () => void 0
		};
		let revoke;
		let disposed = false;
		let releaseLifetime;
		state.dispose = () => {
			if (disposed) return;
			disposed = true;
			revoke?.();
			releaseLifetime?.();
			states.delete(agent);
			active.delete(state);
		};
		states.set(agent, state);
		active.add(state);
		try {
			if (member) revoke = agent.ctx.tools.restrict({ deny: TEAM_TOOL_NAMES.filter((name) => !MEMBER_TOOL_NAMES.includes(name)) });
			releaseLifetime = agent.ctx.effect(() => state.dispose, "metasteer-teams: capability lifetime");
			return state;
		} catch (error) {
			state.dispose();
			throw error;
		}
	}
	ctx.systemPrompt.section({
		name: "metasteer-teams:usage",
		order: config.order ?? 117,
		text: ({ agent }) => {
			return agent !== void 0 && states.get(agent)?.member ? TEAM_MEMBER_PROMPT : captainPrompt;
		}
	});
	onAgentReady(ctx, (agent) => {
		attach(agent);
	});
	ctx.effect(() => () => {
		mounted = false;
		for (const state of [...active]) state.dispose();
	}, "metasteer-teams: capability scopes");
	for (const agent of ctx.agents.list()) attach(agent);
}
//#endregion
//#region src/integrations/metasteer-teams/web-routes.ts
var RequestBodyError = class extends Error {
	status;
	constructor(message, status) {
		super(message);
		this.status = status;
	}
};
/** Bound memory while draining oversized requests so the route can return 413. */
async function readJsonRequest(req, maxBytes = 1e6) {
	const raw = await new Promise((resolve, reject) => {
		let size = 0;
		let settled = false;
		const chunks = [];
		const finish = (error) => {
			if (settled) return;
			settled = true;
			req.off("data", onData);
			req.off("end", onEnd);
			req.off("aborted", onAborted);
			req.off("error", onError);
			if (error) {
				chunks.length = 0;
				req.once("error", () => {});
				req.resume();
				reject(error);
			} else resolve(Buffer.concat(chunks).toString("utf8"));
		};
		const onData = (chunk) => {
			const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			size += part.length;
			if (size > maxBytes) finish(new RequestBodyError("request body is too large", 413));
			else chunks.push(part);
		};
		const onEnd = () => finish();
		const onAborted = () => finish(new RequestBodyError("request body was aborted", 400));
		const onError = () => finish(new RequestBodyError("invalid request body", 400));
		req.on("data", onData);
		req.once("end", onEnd);
		req.once("aborted", onAborted);
		req.once("error", onError);
	});
	let value;
	try {
		value = raw.trim() === "" ? {} : JSON.parse(raw);
	} catch {
		throw new RequestBodyError("invalid JSON", 400);
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new RequestBodyError("body must be an object", 400);
	return value;
}
/** Raw WebServer routes do not inherit Connection's authentication fence. */
function authenticatedWebRoutes(server, connection) {
	return { register(route) {
		return server.register({
			...route,
			async handler(req, res) {
				const gate = connection();
				const rejection = gate === void 0 ? 503 : gate.requestRejection(req);
				if (rejection !== void 0) {
					res.writeHead(rejection, {
						"content-type": "application/json; charset=utf-8",
						"cache-control": "no-store"
					});
					res.end(JSON.stringify({ error: rejection === 503 ? "authentication unavailable" : rejection === 401 ? "unauthorized" : "forbidden" }));
					return;
				}
				await route.handler(req, res);
			}
		});
	} };
}
//#endregion
//#region src/integrations/metasteer-teams/index.ts
/** Web-server service key candidates, newest first. */
const WEB_SERVER_KEYS = ["webServer", "httpServer"];
/** Workspace registry service key candidates, newest first. */
const WORKSPACE_KEYS = ["workspaceRegistry", "workspace"];
const name = "metasteer-teams";
const inject = [
	"tools",
	"llm",
	"subagents",
	"systemPrompt",
	"agents"
];
const fallbackRouteConfig = z.union([z.object({
	provider: z.string().required(),
	model: z.string().required()
}), z.const(void 0)]);
const toolPolicyConfig = z.union([
	z.object({
		allow: z.array(z.string()).min(1).required(),
		deny: z.const(void 0)
	}),
	z.object({
		allow: z.const(void 0),
		deny: z.array(z.string()).min(1).required()
	}),
	z.object({
		allow: z.array(z.string()).min(1).required(),
		deny: z.array(z.string()).min(1).required()
	})
]);
const Config = z.object({
	stateDir: z.string().default(".metasteer-teams"),
	memberProvider: z.string().default("spawn"),
	memberModel: z.string(),
	memberLlmProvider: z.string(),
	executionPrompt: z.string(),
	fallback: fallbackRouteConfig,
	profiles: z.dict(z.object({
		description: z.string(),
		protocol: z.string(),
		executionPrompt: z.string(),
		fallback: fallbackRouteConfig,
		members: z.array(z.object({
			name: z.string().required(),
			role: z.string(),
			provider: z.string(),
			model: z.string(),
			reasoning_effort: z.string(),
			executionPrompt: z.string(),
			fallback: fallbackRouteConfig,
			tool_policy: z.string()
		})).min(1).required(),
		taskPlanning: z.union([z.const("captain"), z.const("seed")]),
		reviewPolicy: z.object({
			requirementsMinRounds: z.natural().min(1),
			requirementsMaxRounds: z.natural().min(1),
			codeMaxRounds: z.natural().min(1),
			maxRepairAttempts: z.natural().min(1),
			requiredReviewers: z.array(z.string())
		}),
		tasks: z.array(z.object({
			id: z.string().required(),
			subject: z.string().required(),
			description: z.string(),
			assignee: z.string(),
			dependencies: z.array(z.string())
		}))
	})).default({}),
	toolPolicies: z.dict(toolPolicyConfig).default({}),
	memberMaxDepth: z.natural().default(0),
	maxMembers: z.natural().min(1).default(8),
	promptSectionOrder: z.natural().default(117),
	slashCommand: z.boolean().default(true)
});
/** The model-facing usage policy: when and how to drive MetasteerTeams. */
function usageSectionText(toolNames, profilesText = "") {
	return `MetasteerTeams captain protocol:
1. Inspect current team state when needed, using metasteer_teams_status. Continue existing work without duplicating its roster/tasks. Create only when no current team exists, with the user's goal as description and approval="required"; automatic approval requires an explicit request to run immediately. Staged plans never spawn or schedule work.
2. Add each needed role once; members inherit your model route unless another is requested/needed. A requested profile goes to create({profile}); it supplies its roster. Seed profiles also supply tasks; captain-planning profiles require your DAG. Do not duplicate either. A member may also select one owner-declared tool policy by id (tool_policy on add_member, a plan member, or a profile member): it is the only way to change which global tools that member sees and may invoke, and you can never pass raw allow/deny lists.
3. Build the complete smallest useful DAG while staged. For an ordinary research/audit plan, pass the roster and dependency graph together in create({plan:{members,tasks}}) to avoid repeated setup rounds. Every task needs a subject; pass kind and assignee explicitly when the plan specifies them. Titles, descriptions and member roles do not set these fields. Dependencies represent prerequisites. Give every required contributor a task or explicit message. Present the plan and end your turn for review; never approve in that planning turn. Approve only after a later explicit user approval or the Web action.
4. Respect Web approve/return/discard control messages. On return, ask what to change before editing; after the answer, use one atomic metasteer_teams_edit_plan batch (edit downstream references before removals), summarize and await review again. Never inspect or edit .metasteer-teams state files or plugin source code to revise plans. Discard does not authorize a replacement.
5. The scheduler dispatches ready tasks after approval. Delegate; do not duplicate slow work or send messages merely to start a stage. Handle reports/user work, then yield when waiting is all that remains: reports wake you automatically. Use status after a delivery or user request, never busy-poll or wait for unassigned members.
6. Tasks carry attempt_id capabilities. Use the current attempt_id; stale means ownership changed. Pause members only on explicit request; later guidance via send_message continues that same attempt. Retry, transfer or take over through reassign_task first; it revokes the old attempt and waits for quiescence. Prefer a member. Captain implementation/review takeover requires a user request. Every takeover is one ready task at a time, finished in this turn; never yield with captain-owned work open.
7. In a running team, correct never-started pending tasks with edit_plan update_task; preserve dependency and ownership contracts instead of cancelling and recreating the graph. A captain can cancel a never-started pending task directly. Active attempts still require reassign_task. Quality kinds (requirements, implementation, verification, review, repair, integration) require objective + acceptance; implementation/repair also require inScope + verify. Derive paths/commands from the workspace/profile, never assume src/ or pnpm test. Review/requirements complete only with verdict=pass; needs_revision/reject fail with findings. Never approve your own implementation or ask for a deliberate failure. When a quality contract itself is wrong (a verify command that cannot pass, an inScope that forbids the file the objective requires), fix it with metasteer_teams_amend_task — captain-only, non-terminal tasks only, frozen after a passing review, and every amendment is recorded in the task's revisions ledger — instead of letting the worker dead-lock or game the gate.
8. When full quality mode is requested: requirements → implementation → verification → review → integration. Plan the entire DAG while staged, including implementation before requirements finishes and integration depending on review round 1. Failed review automatically adds repair + next review and rewires pending downstream gates. Do not recreate this loop, omit integration or depend on a failed task. Review acceptance judges the latest implementation. Do not put smoke-test scripts into task instructions.
9. Halted means the user stopped work (including the captain turn). Resume only on a later explicit user request with a reason, via metasteer_teams_resume or create_task({resume:true,resumeReason}); creating tasks alone never resumes. Escalated means the review loop hit its limit, not a halt. Deployment requires explicit user confirmation.
10. Wait for all required tasks to be terminal and members idle/ready, present results, then delete/archive unless the user wants to continue. Never discard unfinished work without authorization.
11. Official Agent Teams interop: when the host provides the official Agent Teams service, approved teams enable official Team mode and mirror this task DAG to the official shared mission board. Keep metasteer_teams_* as the orchestration source of truth and do not duplicate tasks with team_task_*; tasks created or completed on the official board are reconciled back automatically, and the official board remains the same single source visible to DSH's built-in Team UI and external clients.
12. Use the status orchestration block as your scheduling cockpit: dispatch several ready tasks in parallel when waves show independent work, follow the critical path, rebalance overloaded members using workload and suggested assignments, fix dependency cycles/stalls/failed tasks before adding new work, and use the shared blackboard facts to keep members aligned. Treat official_bridge pending/conflict diagnostics as mirror health; resolve them through metasteer_teams_* actions rather than editing official tasks directly.
Tools: ${toolNames}${profilesText === "" ? "" : `\n\n${profilesText}`}`;
}
function apply(ctx, config) {
	const resolved = {
		stateDir: config.stateDir ?? ".metasteer-teams",
		memberProvider: config.memberProvider ?? "spawn",
		memberModel: config.memberModel,
		memberLlmProvider: config.memberLlmProvider,
		executionPrompt: config.executionPrompt,
		fallback: config.fallback,
		memberMaxDepth: config.memberMaxDepth ?? 0,
		maxMembers: config.maxMembers ?? 8,
		profiles: config.profiles ?? {},
		toolPolicies: parseToolPolicies(config.toolPolicies)
	};
	const metasteerTeamsRuntime = registerMetasteerTeamsTools(ctx, resolved);
	installTeamCapabilities(ctx, {
		stateDir: resolved.stateDir,
		isPendingMember: metasteerTeamsRuntime.isPendingMember,
		order: config.promptSectionOrder,
		captainPrompt: () => usageSectionText(TEAM_TOOL_NAMES.join(", "), formatProfilesForPrompt(config.profiles))
	});
	ctx.effect(() => installOfficialTeamBridge(ctx, resolved.stateDir), "metasteer-teams: official Agent Teams bridge");
	/** Shared Host-side team actions used by native Web routes and the E2E mobile control bridge. */
	const handleTeamsHalt = async (payload) => {
		const sessionId = typeof payload.sessionId === "string" ? payload.sessionId.trim() : "";
		const teamId = typeof payload.teamId === "string" ? payload.teamId.trim() : "";
		if (sessionId === "" || teamId === "") return {
			status: 400,
			body: { error: "sessionId and teamId are required" }
		};
		const resolvedCaptain = await resolveRouteCaptain(ctx, sessionId, teamId, resolved.stateDir);
		if (resolvedCaptain === void 0) return {
			status: 409,
			body: { error: "captain session is not attached and could not be resumed" }
		};
		try {
			return {
				status: 200,
				body: await haltTeamWork({
					ctx,
					stateRoot: resolvedCaptain.stateRoot,
					teamId,
					captain: resolvedCaptain.captain
				})
			};
		} catch (error) {
			ctx.logger.warn(`metasteer-teams: halt failed for ${teamId}: ${String(error)}`);
			return {
				status: 500,
				body: { error: "failed to stop the team" }
			};
		}
	};
	const handleTeamsPlan = async (payload) => {
		const sessionId = typeof payload["sessionId"] === "string" ? payload["sessionId"].trim() : "";
		const teamId = typeof payload["teamId"] === "string" ? payload["teamId"].trim() : "";
		const action = typeof payload["action"] === "string" ? payload["action"] : "";
		if (sessionId === "" || teamId === "" || action === "") return {
			status: 400,
			body: { error: "sessionId, teamId, and action are required" }
		};
		let resolvedCaptain;
		try {
			resolvedCaptain = await resolveRouteCaptain(ctx, sessionId, teamId, resolved.stateDir);
		} catch (error) {
			return {
				status: 409,
				body: { error: `route resolve: ${error instanceof Error ? error.message : String(error)}` }
			};
		}
		if (resolvedCaptain === void 0) return {
			status: 409,
			body: { error: "captain session is not attached and could not be resumed" }
		};
		const { captain, team, stateRoot } = resolvedCaptain;
		try {
			if (action === "approve") {
				const approved = await metasteerTeamsRuntime.approveStagedTeam(captain, teamId);
				try {
					captain.steer(createUserMessage({
						content: [{
							type: "text",
							text: stagedPlanApprovedContext(team.name)
						}],
						source: metasteerTeamsSource({ kind: "metasteer-teams" }, observedSessionFormatVersion(captain))
					}));
				} catch (error) {
					ctx.logger.warn(`metasteer-teams: approval notification failed for ${teamId}: ${String(error)}`);
				}
				return {
					status: 200,
					body: {
						ok: true,
						phase: "running",
						...approved
					}
				};
			}
			if (action === "continue") return {
				status: 200,
				body: {
					ok: true,
					phase: "staged",
					review: "awaiting_feedback",
					...await metasteerTeamsRuntime.continueStagedPlanning(captain, teamId)
				}
			};
			if (action === "discard") return {
				status: 200,
				body: {
					ok: true,
					phase: "archived",
					...await metasteerTeamsRuntime.discardStagedTeam(captain, teamId)
				}
			};
			const dependencies = Array.isArray(payload["dependencies"]) ? payload["dependencies"].filter((item) => typeof item === "string") : [];
			let mutation;
			if (action === "update_member") {
				if (typeof payload["memberName"] !== "string" || typeof payload["provider"] !== "string" || typeof payload["model"] !== "string") throw new Error("memberName, provider, and model are required");
				mutation = {
					action,
					memberName: payload["memberName"],
					provider: payload["provider"],
					model: payload["model"],
					...typeof payload["role"] === "string" || payload["role"] === null ? { role: payload["role"] } : {},
					...typeof payload["reasoningEffort"] === "string" || payload["reasoningEffort"] === null ? { reasoningEffort: payload["reasoningEffort"] } : {},
					...typeof payload["executionPrompt"] === "string" || payload["executionPrompt"] === null ? { executionPrompt: payload["executionPrompt"] } : {},
					...typeof payload["tool_policy"] === "string" ? { toolPolicy: payload["tool_policy"] } : {}
				};
			} else if (action === "update_task") {
				if (typeof payload["taskId"] !== "string" || typeof payload["subject"] !== "string") throw new Error("taskId and subject are required");
				mutation = {
					action,
					taskId: payload["taskId"],
					subject: payload["subject"],
					dependencies,
					...typeof payload["description"] === "string" || payload["description"] === null ? { description: payload["description"] } : {},
					...typeof payload["assignee"] === "string" || payload["assignee"] === null ? { assignee: payload["assignee"] } : {}
				};
			} else if (action === "add_task") {
				if (typeof payload["subject"] !== "string") throw new Error("subject is required");
				mutation = {
					action,
					subject: payload["subject"],
					dependencies,
					...typeof payload["description"] === "string" || payload["description"] === null ? { description: payload["description"] } : {},
					...typeof payload["assignee"] === "string" || payload["assignee"] === null ? { assignee: payload["assignee"] } : {}
				};
			} else if (action === "remove_task") {
				if (typeof payload["taskId"] !== "string") throw new Error("taskId is required");
				mutation = {
					action,
					taskId: payload["taskId"]
				};
			} else throw new Error(`unknown plan action "${action}"`);
			const updated = await metasteerTeamsRuntime.updateStagedPlan(captain, teamId, mutation);
			return {
				status: 200,
				body: {
					ok: true,
					phase: updated.phase,
					members: updated.members.length,
					tasks: updated.tasks.length
				}
			};
		} catch (error) {
			return {
				status: 409,
				body: { error: error instanceof Error ? error.message : "plan operation failed" }
			};
		}
	};
	if (config.slashCommand ?? true) {
		ctx.inject(["commands"], (commandCtx) => {
			registerMetasteerTeamsCommand(commandCtx, () => config.profiles ?? {});
		});
		installMetasteerTeamsGestureBoundary(ctx, () => config.profiles ?? {});
	}
	let webRegistered = false;
	/**
	* Resolve the captain Agent for a web route even when the session is cold.
	*
	* An App can invoke approve/halt after a Host restart, when the captain has
	* not been opened in this process yet. The former route returned 409
	* `captain session is not attached`, which made a real staged plan impossible
	* to approve from the phone. Resolve the team snapshot from the same
	* workspace roots used by `/state`, then resume the recorded captain through
	* the public session controller without sending a prompt.
	*/
	async function resolveRouteCaptain(ctx, sessionId, teamId, stateDir) {
		const resident = ctx.agents.get(sessionId);
		const registry = ctx.get("workspaceRegistry") ?? ctx.get("workspace");
		const controller = ctx.get("sessionController");
		let stateRoot;
		let team;
		if (resident !== void 0) {
			const cwd = resident.session.header.cwd ?? process.cwd();
			stateRoot = join(cwd, stateDir);
			team = await findTeamByCaptain(stateRoot, resident.id, await leadIdentityOfAsync(ctx, resident.session));
		} else if (registry?.list !== void 0) for (const workspace of registry.list()) {
			if (typeof workspace.path !== "string" || workspace.path === "") continue;
			const candidateRoot = join(workspace.path, stateDir);
			const candidate = await readTeam(candidateRoot, teamId);
			ctx.logger.info(`metasteer-teams route candidate: root=${candidateRoot} team=${teamId} found=${candidate !== void 0} captain=${candidate?.captainSessionId ?? "none"}`);
			if (candidate !== void 0 && candidate.captainSessionId === sessionId) {
				stateRoot = candidateRoot;
				team = candidate;
				break;
			}
		}
		if (team === void 0 || stateRoot === void 0 || team.id !== teamId) throw new Error(`team snapshot ${teamId} not found in registered workspace roots (root=${stateRoot ?? "none"}, readId=${team?.id ?? "none"})`);
		if (resident !== void 0) return {
			captain: resident,
			team,
			stateRoot
		};
		if (controller?.resolveAgent === void 0) throw new Error("session controller does not expose resolveAgent for cold captain activation");
		try {
			const result = await controller.resolveAgent(sessionId);
			if ("error" in result) throw new Error(`${result.error.code ?? "session_error"}: ${result.error.message ?? "agent activation failed"}`);
			const resumed = result.agent ?? ctx.agents.get(sessionId);
			if (resumed === void 0) throw new Error("session controller resolved without publishing the captain agent");
			return {
				captain: resumed,
				team,
				stateRoot
			};
		} catch (error) {
			throw new Error(`resume failed for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	const registerWebSurface = () => {
		if (webRegistered) return;
		const anyCtx = ctx;
		const rawWebServer = ctx.get(WEB_SERVER_KEYS[0]) ?? ctx.get(WEB_SERVER_KEYS[1]) ?? anyCtx.webServer ?? anyCtx.httpServer;
		const workspaceRegistry = ctx.get(WORKSPACE_KEYS[0]) ?? ctx.get(WORKSPACE_KEYS[1]) ?? anyCtx.workspaceRegistry ?? anyCtx.workspace;
		if (rawWebServer === void 0 || workspaceRegistry === void 0) return;
		const webServer = authenticatedWebRoutes(rawWebServer, () => {
			return ctx.get("connection") ?? anyCtx.connection;
		});
		webRegistered = true;
		ctx.effect(() => webServer.register({
			kind: "exact",
			path: "/plugins/metasteer-teams/state",
			handler: async (req, res) => {
				const url = new URL(req.url ?? "/", "http://x");
				const roots = workspaceRegistry.list().map((workspace) => ({
					workspace: workspace.title,
					workspacePath: workspace.path,
					stateRoot: join(workspace.path, resolved.stateDir)
				}));
				const snapshots = url.searchParams.get("archived") === "1" ? await collectArchivedTeamsActivity(ctx, roots) : await collectTeamsActivity(ctx, roots);
				const body = JSON.stringify({ teams: snapshots });
				res.writeHead(200, {
					"content-type": "application/json; charset=utf-8",
					"cache-control": "no-store"
				});
				res.end(body);
			}
		}), "metasteer-teams: activity route");
		ctx.effect(() => webServer.register({
			kind: "exact",
			path: "/plugins/metasteer-teams/halt",
			handler: async (req, res) => {
				if (req.method !== "POST") {
					res.writeHead(405, {
						allow: "POST",
						"cache-control": "no-store"
					});
					res.end();
					return;
				}
				let payload;
				try {
					payload = await readJsonRequest(req);
				} catch (error) {
					res.writeHead(error instanceof RequestBodyError ? error.status : 400, {
						"content-type": "application/json; charset=utf-8",
						"cache-control": "no-store"
					});
					res.end(JSON.stringify({ error: error instanceof Error ? error.message : "invalid request body" }));
					return;
				}
				const sessionId = typeof payload.sessionId === "string" ? payload.sessionId.trim() : "";
				const teamId = typeof payload.teamId === "string" ? payload.teamId.trim() : "";
				if (sessionId === "" || teamId === "") {
					res.writeHead(400, {
						"content-type": "application/json; charset=utf-8",
						"cache-control": "no-store"
					});
					res.end(JSON.stringify({ error: "sessionId and teamId are required" }));
					return;
				}
				const resolvedCaptain = await resolveRouteCaptain(ctx, sessionId, teamId, resolved.stateDir);
				if (resolvedCaptain === void 0) {
					res.writeHead(409, {
						"content-type": "application/json; charset=utf-8",
						"cache-control": "no-store"
					});
					res.end(JSON.stringify({ error: "captain session is not attached and could not be resumed" }));
					return;
				}
				const { captain, team, stateRoot } = resolvedCaptain;
				try {
					const result = await haltTeamWork({
						ctx,
						stateRoot,
						teamId,
						captain
					});
					res.writeHead(200, {
						"content-type": "application/json; charset=utf-8",
						"cache-control": "no-store"
					});
					res.end(JSON.stringify(result));
				} catch (error) {
					ctx.logger.warn(`metasteer-teams: halt failed for ${teamId}: ${String(error)}`);
					res.writeHead(500, {
						"content-type": "application/json; charset=utf-8",
						"cache-control": "no-store"
					});
					res.end(JSON.stringify({ error: "failed to stop the team" }));
				}
			}
		}), "metasteer-teams: halt route");
		ctx.effect(() => webServer.register({
			kind: "exact",
			path: "/plugins/metasteer-teams/plan",
			handler: async (req, res) => {
				if (req.method !== "POST") {
					res.writeHead(405, {
						allow: "POST",
						"cache-control": "no-store"
					});
					res.end();
					return;
				}
				let payload;
				try {
					payload = await readJsonRequest(req);
				} catch (error) {
					res.writeHead(error instanceof RequestBodyError ? error.status : 400, {
						"content-type": "application/json; charset=utf-8",
						"cache-control": "no-store"
					});
					res.end(JSON.stringify({ error: error instanceof Error ? error.message : "invalid request body" }));
					return;
				}
				const sessionId = typeof payload["sessionId"] === "string" ? payload["sessionId"].trim() : "";
				const teamId = typeof payload["teamId"] === "string" ? payload["teamId"].trim() : "";
				const action = typeof payload["action"] === "string" ? payload["action"] : "";
				if (sessionId === "" || teamId === "" || action === "") {
					res.writeHead(400, {
						"content-type": "application/json; charset=utf-8",
						"cache-control": "no-store"
					});
					res.end(JSON.stringify({ error: "sessionId, teamId, and action are required" }));
					return;
				}
				let resolvedCaptain;
				try {
					resolvedCaptain = await resolveRouteCaptain(ctx, sessionId, teamId, resolved.stateDir);
				} catch (error) {
					res.writeHead(409, {
						"content-type": "application/json; charset=utf-8",
						"cache-control": "no-store"
					});
					res.end(JSON.stringify({ error: `route resolve: ${error instanceof Error ? error.message : String(error)}` }));
					return;
				}
				if (resolvedCaptain === void 0) {
					res.writeHead(409, {
						"content-type": "application/json; charset=utf-8",
						"cache-control": "no-store"
					});
					res.end(JSON.stringify({ error: "captain session is not attached and could not be resumed" }));
					return;
				}
				const { captain, team, stateRoot } = resolvedCaptain;
				try {
					if (action === "approve") {
						const approved = await metasteerTeamsRuntime.approveStagedTeam(captain, teamId);
						try {
							captain.steer(createUserMessage({
								content: [{
									type: "text",
									text: stagedPlanApprovedContext(team.name)
								}],
								source: metasteerTeamsSource({ kind: "metasteer-teams" }, observedSessionFormatVersion(captain))
							}));
						} catch (error) {
							ctx.logger.warn(`metasteer-teams: approval notification failed for ${teamId}: ${String(error)}`);
						}
						res.writeHead(200, {
							"content-type": "application/json; charset=utf-8",
							"cache-control": "no-store"
						});
						res.end(JSON.stringify({
							ok: true,
							phase: "running",
							...approved
						}));
						return;
					}
					if (action === "continue") {
						const continued = await metasteerTeamsRuntime.continueStagedPlanning(captain, teamId);
						res.writeHead(200, {
							"content-type": "application/json; charset=utf-8",
							"cache-control": "no-store"
						});
						res.end(JSON.stringify({
							ok: true,
							phase: "staged",
							review: "awaiting_feedback",
							...continued
						}));
						return;
					}
					if (action === "discard") {
						const discarded = await metasteerTeamsRuntime.discardStagedTeam(captain, teamId);
						res.writeHead(200, {
							"content-type": "application/json; charset=utf-8",
							"cache-control": "no-store"
						});
						res.end(JSON.stringify({
							ok: true,
							phase: "archived",
							...discarded
						}));
						return;
					}
					const dependencies = Array.isArray(payload["dependencies"]) ? payload["dependencies"].filter((item) => typeof item === "string") : [];
					let mutation;
					if (action === "update_member") {
						if (typeof payload["memberName"] !== "string" || typeof payload["provider"] !== "string" || typeof payload["model"] !== "string") throw new Error("memberName, provider, and model are required");
						mutation = {
							action,
							memberName: payload["memberName"],
							provider: payload["provider"],
							model: payload["model"],
							...typeof payload["role"] === "string" || payload["role"] === null ? { role: payload["role"] } : {},
							...typeof payload["reasoningEffort"] === "string" || payload["reasoningEffort"] === null ? { reasoningEffort: payload["reasoningEffort"] } : {},
							...typeof payload["executionPrompt"] === "string" || payload["executionPrompt"] === null ? { executionPrompt: payload["executionPrompt"] } : {},
							...typeof payload["tool_policy"] === "string" ? { toolPolicy: payload["tool_policy"] } : {}
						};
					} else if (action === "update_task") {
						if (typeof payload["taskId"] !== "string" || typeof payload["subject"] !== "string") throw new Error("taskId and subject are required");
						mutation = {
							action,
							taskId: payload["taskId"],
							subject: payload["subject"],
							dependencies,
							...typeof payload["description"] === "string" || payload["description"] === null ? { description: payload["description"] } : {},
							...typeof payload["assignee"] === "string" || payload["assignee"] === null ? { assignee: payload["assignee"] } : {}
						};
					} else if (action === "add_task") {
						if (typeof payload["subject"] !== "string") throw new Error("subject is required");
						mutation = {
							action,
							subject: payload["subject"],
							dependencies,
							...typeof payload["description"] === "string" || payload["description"] === null ? { description: payload["description"] } : {},
							...typeof payload["assignee"] === "string" || payload["assignee"] === null ? { assignee: payload["assignee"] } : {}
						};
					} else if (action === "remove_task") {
						if (typeof payload["taskId"] !== "string") throw new Error("taskId is required");
						mutation = {
							action,
							taskId: payload["taskId"]
						};
					} else throw new Error(`unknown plan action "${action}"`);
					const updated = await metasteerTeamsRuntime.updateStagedPlan(captain, teamId, mutation);
					res.writeHead(200, {
						"content-type": "application/json; charset=utf-8",
						"cache-control": "no-store"
					});
					res.end(JSON.stringify({
						ok: true,
						phase: updated.phase,
						members: updated.members.length,
						tasks: updated.tasks.length
					}));
				} catch (error) {
					res.writeHead(409, {
						"content-type": "application/json; charset=utf-8",
						"cache-control": "no-store"
					});
					res.end(JSON.stringify({ error: error instanceof Error ? error.message : "plan operation failed" }));
				}
			}
		}), "metasteer-teams: plan route");
		const artDir = fileURLToPath(new URL("../assets/metasteer-teams/", import.meta.url));
		const ART_ALLOWLIST = /* @__PURE__ */ new Set([
			"team-lead-v2.png",
			"member-researcher-v2.png",
			"member-engineer-v2.png",
			"member-qa-v2.png",
			"member-designer-v2.png",
			"member-security-v2.png",
			"member-docs-v2.png",
			"member-data-v2.png",
			"member-operator-v2.png",
			"action-working-v2.png",
			"action-thinking-v2.png",
			"action-reporting-v2.png",
			"action-celebrating-v2.png",
			"action-sleeping-v2.png",
			"action-sending-v2.png"
		]);
		ctx.effect(() => webServer.register({
			kind: "prefix",
			path: "/plugins/metasteer-teams/assets",
			handler: async (req, res) => {
				let name;
				try {
					name = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname.split("/").pop() ?? "");
				} catch {
					res.writeHead(404);
					res.end();
					return;
				}
				if (!ART_ALLOWLIST.has(name)) {
					res.writeHead(404);
					res.end();
					return;
				}
				try {
					const data = await readFile(join(artDir, name));
					res.writeHead(200, {
						"content-type": "image/png",
						"cache-control": "public, max-age=86400"
					});
					res.end(data);
				} catch (error) {
					ctx.logger.warn(`metasteer-teams: artwork read failed for ${name}: ${String(error)}`);
					res.writeHead(404);
					res.end();
				}
			}
		}), "metasteer-teams: artwork route");
	};
	try {
		const hooks = ctx;
		hooks.__metasteerTeamsActivity = (roots) => collectTeamsActivity(ctx, roots);
		hooks.__metasteerTeamsArchivedActivity = (roots) => collectArchivedTeamsActivity(ctx, roots);
		hooks.__metasteerTeamsPlan = handleTeamsPlan;
		hooks.__metasteerTeamsHalt = handleTeamsHalt;
	} catch {}
	registerWebSurface();
	ctx.on("internal/service", (name) => {
		if (WEB_SERVER_KEYS.includes(name) || WORKSPACE_KEYS.includes(name)) registerWebSurface();
	});
}
//#endregion
export { Config, apply, inject, name, usageSectionText };

//# sourceMappingURL=index.mjs.map