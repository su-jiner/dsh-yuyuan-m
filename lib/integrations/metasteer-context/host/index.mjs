import { createRequire } from "node:module";
import z from "@deepseek-ai/schemastery";
import { deriveEventMessage, interruptedTurnClosers } from "@deepseek-ai/dsh-session";
import { basename, dirname, isAbsolute, join, normalize, relative } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { chmod, copyFile, link, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z as z$1 } from "zod";
import { getHeapStatistics } from "node:v8";
import { performance as performance$1 } from "node:perf_hooks";
import { homedir } from "node:os";
//#region src/integrations/metasteer-context/shared/estimate.ts
const CHARS_PER_TOKEN$1 = 4;
const ROLE_OVERHEAD$1 = 4;
const BLOCK_OVERHEAD$1 = 4;
function estimateSystemTokens(text) {
	if (typeof text !== "string" || text.length === 0) return 0;
	return Math.ceil(text.length / CHARS_PER_TOKEN$1) + ROLE_OVERHEAD$1;
}
function estimateTextTokens(text) {
	return Math.ceil(text.length / CHARS_PER_TOKEN$1) + BLOCK_OVERHEAD$1;
}
function estimateSystemContent(blocks) {
	if (!Array.isArray(blocks) || blocks.length === 0) return 0;
	let characters = 0;
	for (const block of blocks) {
		const text = block !== null && typeof block === "object" && block.type === "text" ? block.text : void 0;
		if (typeof text === "string") {
			characters += text.length;
			continue;
		}
		try {
			const json = JSON.stringify(block);
			if (typeof json === "string") characters += json.length;
		} catch {}
	}
	return Math.ceil(characters / CHARS_PER_TOKEN$1) + ROLE_OVERHEAD$1;
}
//#endregion
//#region src/integrations/metasteer-context/shared/imageTokens.ts
const PATCH_SIZE = 14;
const DOWNSAMPLE_RATIO = 3;
const MAX_WH_RATIO = 8;
const MIN_PIXELS = 147456;
const floorDiv = (a, b) => Math.floor(a / b);
const ceilDiv = (a, b) => Math.floor((a + b - 1) / b);
function gridTokens(rows, cols) {
	let n = rows * (cols + 1) + 2;
	if (rows % 2 === 1) n += cols + 1;
	n += ceilDiv(rows, 2) * (cols + 1) % 2 * 2;
	return n;
}
function solveResizeRatio(height, width, budget) {
	const ratio = height / width;
	const gridW = Math.sqrt((budget - 2) / ratio + .25) - .5;
	const gridH = gridW * ratio;
	const unit = 42;
	let bestHeight;
	let bestWidth;
	if (gridW < 1) {
		let rows = floorDiv(budget - 2, 2);
		/* v8 ignore else */
		if (rows % 2 === 1) rows -= 1;
		bestWidth = unit;
		bestHeight = rows * unit;
	} else if (gridH < 2) {
		const cols = floorDiv(budget - 2, 2) - 1;
		if (cols <= 1) throw new Error("image tokens: budget too small to solve");
		bestHeight = 84;
		bestWidth = cols * unit;
	} else {
		const cols = Math.trunc(gridW);
		let rows = Math.trunc(gridH);
		if (rows % 2 === 1) rows -= 1;
		const scale = Math.min(cols * unit / width, rows * unit / height);
		bestWidth = Math.trunc(width * scale / PATCH_SIZE) * PATCH_SIZE;
		bestHeight = Math.trunc(height * scale / PATCH_SIZE) * PATCH_SIZE;
	}
	const nLlmH = ceilDiv(floorDiv(bestHeight, PATCH_SIZE), DOWNSAMPLE_RATIO);
	const nLlmW = ceilDiv(floorDiv(bestWidth, PATCH_SIZE), DOWNSAMPLE_RATIO);
	return {
		nLlmH,
		nLlmW,
		bestHeight,
		bestWidth,
		numTokens: gridTokens(nLlmH, nLlmW)
	};
}
function safeResize(height, width, paddedHeight, paddedWidth) {
	const nLlmH = ceilDiv(floorDiv(paddedHeight, PATCH_SIZE), DOWNSAMPLE_RATIO);
	const nLlmW = ceilDiv(floorDiv(paddedWidth, PATCH_SIZE), DOWNSAMPLE_RATIO);
	const pad = 3;
	const budget = 381;
	let result = {
		nLlmH,
		nLlmW,
		bestHeight: paddedHeight,
		bestWidth: paddedWidth,
		numTokens: gridTokens(nLlmH, nLlmW)
	};
	if (result.numTokens > budget) {
		result = solveResizeRatio(height, width, budget);
		let nextBudget = budget;
		while (result.numTokens > budget) {
			nextBudget -= 1;
			result = solveResizeRatio(height, width, nextBudget);
		}
	}
	result.numTokens += pad;
	return result;
}
function calcResizeInner(width, height) {
	let w = width;
	let h = height;
	if (w > h * MAX_WH_RATIO) w = h * MAX_WH_RATIO;
	const pixels = w * h;
	if (pixels < MIN_PIXELS && pixels > 0) {
		const scale = Math.sqrt(MIN_PIXELS / pixels);
		w = Math.trunc(w * scale);
		h = Math.trunc(h * scale);
	}
	const paddedWidth = ceilDiv(w, PATCH_SIZE) * PATCH_SIZE;
	const paddedHeight = ceilDiv(h, PATCH_SIZE) * PATCH_SIZE;
	return safeResize(h, w, paddedHeight, paddedWidth);
}
function estimateImageTokens(width, height) {
	if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
	try {
		let result = calcResizeInner(width, height);
		for (let i = 1; i < 10; i++) {
			const next = calcResizeInner(result.bestWidth, result.bestHeight);
			if (next.nLlmH === result.nLlmH && next.nLlmW === result.nLlmW && next.bestHeight === result.bestHeight && next.bestWidth === result.bestWidth && next.numTokens === result.numTokens) return result.numTokens;
			result = next;
		}
		return null;
	} catch {
		/* v8 ignore next */
		return null;
	}
}
//#endregion
//#region src/integrations/metasteer-context/host/pricing.ts
const CHARS_PER_TOKEN = 4;
const BLOCK_OVERHEAD = 4;
const ROLE_OVERHEAD = 4;
function estimateToolsTotal(tools) {
	return tools.length > 0 ? Math.ceil(JSON.stringify(tools).length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD : 0;
}
const textBlockPrice = (block) => estimateTextTokens(block.text || "");
const callBlockPrice = (block) => Math.ceil((block.name || "").length / CHARS_PER_TOKEN) + Math.ceil((block.arguments || "").length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD;
function sumBlocks(blocks, type, price) {
	let tokens = 0;
	if (!Array.isArray(blocks)) return tokens;
	for (const item of blocks) {
		if (item === null || typeof item !== "object") continue;
		const block = item;
		if (block.type === type) tokens += price(block);
	}
	return tokens;
}
function estimateBlocks(blocks) {
	let tokens = 0;
	if (!Array.isArray(blocks)) return 0;
	for (const item of blocks) {
		if (item === null || typeof item !== "object") {
			tokens += BLOCK_OVERHEAD;
			continue;
		}
		const block = item;
		switch (block.type) {
			case "text":
			case "reasoning":
				tokens += textBlockPrice(block);
				break;
			case "tool-call":
				tokens += callBlockPrice(block);
				break;
			case "image": {
				const ref = block.attachment;
				const priced = ref !== null && typeof ref === "object" && typeof ref.width === "number" && typeof ref.height === "number" ? estimateImageTokens(ref.width, ref.height) : null;
				tokens += (priced ?? Math.ceil(JSON.stringify(block).length / CHARS_PER_TOKEN)) + BLOCK_OVERHEAD;
				break;
			}
			default: tokens += BLOCK_OVERHEAD + Math.ceil(JSON.stringify(block).length / CHARS_PER_TOKEN);
		}
	}
	return tokens;
}
function estimateReasoningTokens(blocks) {
	return sumBlocks(blocks, "reasoning", textBlockPrice);
}
function estimateCallTokens(blocks) {
	return sumBlocks(blocks, "tool-call", callBlockPrice);
}
function estimateAnswerTokens(blocks) {
	return sumBlocks(blocks, "text", textBlockPrice);
}
function estimateMessage(message, emptyIsZero = false) {
	if (emptyIsZero && (message === null || message === void 0 || !Array.isArray(message.content) || message.content.length === 0)) return 0;
	return estimateBlocks(message?.content) + ROLE_OVERHEAD;
}
function estimateToolSchema(tool) {
	return Math.ceil(JSON.stringify(tool).length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD;
}
function imageCountOf(blocks) {
	let count = 0;
	if (!Array.isArray(blocks)) return 0;
	for (const item of blocks) {
		if (item === null || typeof item !== "object") continue;
		const block = item;
		if (block.type === "image") count++;
		else if (Array.isArray(block.content)) count += imageCountOf(block.content);
	}
	return count;
}
function firstText(blocks) {
	if (!Array.isArray(blocks)) return "";
	for (const item of blocks) {
		if (item === null || typeof item !== "object") continue;
		const b = item;
		if (b.type === "text" && typeof b.text === "string" && b.text.trim() !== "") return b.text.replace(/\s+/g, " ").trim().slice(0, 80);
	}
	return "";
}
function toolCallNames(blocks) {
	const names = [];
	if (!Array.isArray(blocks)) return names;
	for (const item of blocks) {
		if (item === null || typeof item !== "object") continue;
		const b = item;
		if (b.type === "tool-call" && typeof b.name === "string") names.push(b.name);
	}
	return names;
}
function injectionSourceName(source) {
	if (source?.kind === "agent-instructions" && Array.isArray(source.changes)) {
		const paths = [];
		for (const change of source.changes) {
			const path = change?.path;
			if (typeof path === "string" && path !== "" && !paths.includes(path)) paths.push(path);
		}
		if (paths.length > 0) return paths.join(", ");
	}
	const plugin = source?.plugin;
	if (typeof plugin === "string" && plugin !== "") return plugin;
	const kind = source?.kind;
	return typeof kind === "string" && kind !== "" ? kind : "";
}
function isInjection(source) {
	return source !== null && source !== void 0 && (typeof source.kind === "string" && source.kind !== "" && source.kind !== "user" || typeof source.form === "string");
}
//#endregion
//#region src/integrations/metasteer-context/host/logShapes.ts
function isTokenChunk(chunk) {
	if (chunk === null || typeof chunk !== "object") return false;
	const c = chunk;
	switch (c.type) {
		case "text-delta":
		case "reasoning-delta": return typeof c.text === "string" && c.text !== "";
		case "tool-call-delta": return typeof c.argumentsDelta === "string" && c.argumentsDelta !== "" || c.name !== void 0;
		default: return false;
	}
}
function decodeKindOfBlock(blockType) {
	if (blockType === "reasoning") return "reasoning";
	if (blockType === "text") return "text";
	if (blockType === "tool-call") return "toolarg";
}
function runFirstTokenTime(record) {
	const time0 = record.time0;
	if (typeof time0 !== "number" || !Number.isFinite(time0)) return void 0;
	if (record.type === "tool-call-chunks" && record.name !== void 0) return time0;
	const fragments = record.type === "tool-call-chunks" ? record.args : record.texts;
	if (!Array.isArray(fragments)) return void 0;
	const dt = Array.isArray(record.dt) ? record.dt : [];
	let time = time0;
	for (const [index, fragment] of fragments.entries()) {
		if (index > 0) {
			const step = dt[index - 1];
			if (typeof step !== "number" || !Number.isFinite(step)) return void 0;
			time += step;
		}
		if (typeof fragment === "string" && fragment !== "") return time;
	}
}
function firstTokenTimeOfStream(stream) {
	return streamTimingOf(stream, NaN).firstToken;
}
function streamTimingOf(stream, endTime) {
	const tally = {
		spans: {
			reasoning: 0,
			text: 0,
			toolarg: 0
		},
		blocks: {
			reasoning: 0,
			text: 0,
			toolarg: 0
		}
	};
	const spans = [];
	const result = {
		spans,
		tally
	};
	if (!Array.isArray(stream)) return result;
	const markersReadable = Number.isFinite(endTime);
	let firstToken;
	let kind;
	let since = 0;
	const close = (to) => {
		if (kind === void 0 || to <= since) return;
		spans.push({
			kind,
			start: since,
			end: to
		});
		tally.spans[kind] += to - since;
	};
	for (const record of stream) {
		if (record === null || typeof record !== "object") continue;
		const r = record;
		if (r.type === "chunk") {
			const chunk = r.chunk !== null && typeof r.chunk === "object" ? r.chunk : null;
			const time = r.time;
			if (!Number.isFinite(time)) continue;
			if (markersReadable && chunk !== null && chunk.type === "block-start") {
				close(time);
				kind = decodeKindOfBlock(chunk.blockType);
				if (kind !== void 0) tally.blocks[kind] += 1;
				since = time;
			} else if (firstToken === void 0 && isTokenChunk(chunk)) firstToken = time;
			if (!markersReadable && firstToken !== void 0) break;
			continue;
		}
		if (firstToken === void 0) firstToken = runFirstTokenTime(r);
		if (!markersReadable && firstToken !== void 0) break;
	}
	if (markersReadable) close(endTime);
	if (firstToken !== void 0) result.firstToken = firstToken;
	return result;
}
function replaceRangeOf(surfaceOp) {
	if (surfaceOp === null || typeof surfaceOp !== "object") return null;
	const op = surfaceOp;
	if (op.op !== "replace") return null;
	const { startSeq: start, endSeq: end } = op;
	if (typeof start !== "number" || !Number.isFinite(start)) return null;
	if (typeof end !== "number" || !Number.isFinite(end)) return null;
	return {
		start,
		end
	};
}
//#endregion
//#region src/integrations/metasteer-context/shared/fileOps.ts
function parseCallArgs(raw) {
	if (typeof raw !== "string" || raw === "") return null;
	try {
		const parsed = JSON.parse(raw);
		return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
	} catch {
		return null;
	}
}
const KIND_BY_TOOL = {
	read: "read",
	read_image: "read",
	write: "write",
	edit: "write",
	grep: "search",
	glob: "search"
};
function kindOfTool(tool) {
	if (tool === void 0) return null;
	return KIND_BY_TOOL[tool] ?? null;
}
function kindOfCall(tool, args) {
	if (tool === "str_replace_editor") return args !== null && args.command === "view" ? "read" : "write";
	return kindOfTool(tool);
}
function opBearingTool(tool) {
	return tool === "str_replace_editor" || kindOfTool(tool) !== null;
}
function rawArgsNeeded(tool) {
	return opBearingTool(tool) || tool === "run_code";
}
function pathOfArgs(tool, args) {
	if (args === null) return null;
	if (tool === "grep" || tool === "glob") {
		const p = args.path;
		if (typeof p === "string" && p !== "") return p;
		const pattern = args.pattern;
		return typeof pattern === "string" && pattern !== "" ? pattern : null;
	}
	for (const k of [
		"file_path",
		"filePath",
		"path"
	]) {
		const v = args[k];
		if (typeof v === "string" && v !== "") return v;
	}
	return null;
}
function linesOf(s) {
	if (s === "") return 0;
	let n = 0;
	for (let i = 0; i < s.length; i++) if (s[i] === "\n") n++;
	return s.endsWith("\n") ? n : n + 1;
}
function pairOf(added, removed) {
	return {
		added: typeof added === "string" ? linesOf(added) : 0,
		removed: typeof removed === "string" ? linesOf(removed) : 0
	};
}
function deltaOf(tool, args) {
	if (tool === "edit") return pairOf(args.new_string, args.old_string);
	if (tool === "write") return pairOf(args.content, void 0);
	if (tool === "str_replace_editor") {
		if (args.command === "str_replace") return pairOf(args.new_str, args.old_str);
		if (args.command === "insert") return pairOf(args.new_str, void 0);
		if (args.command === "create") return pairOf(args.file_text, void 0);
	}
	return {
		added: 0,
		removed: 0
	};
}
function readWindowOf(meta) {
	if (meta === null || typeof meta !== "object") return null;
	const m = meta;
	if (typeof m.path !== "string" || m.path === "") return null;
	if (typeof m.offset !== "number" || !Number.isFinite(m.offset) || m.offset < 1) return null;
	if (!Array.isArray(m.lines) || m.lines.length === 0) return null;
	return {
		start: m.offset,
		count: m.lines.length
	};
}
function readEstimateOf(args) {
	const limit = args.limit;
	return typeof limit === "number" && Number.isFinite(limit) && limit > 0 ? {
		count: Math.floor(limit),
		est: true
	} : void 0;
}
function readOf(meta, args) {
	const win = readWindowOf(meta);
	if (win !== null) return {
		start: win.start,
		count: win.count
	};
	return readEstimateOf(args);
}
function searchDetailOf(args) {
	const pattern = args?.pattern;
	if (typeof pattern !== "string" || pattern === "") return void 0;
	const include = args?.include;
	return typeof include === "string" && include !== "" ? `${pattern} (${include})` : pattern;
}
function searchFilesOf(meta) {
	if (meta === null || typeof meta !== "object") return null;
	const m = meta;
	if (m.truncated !== false) return null;
	const files = [];
	if (m.shape === "matches" && Array.isArray(m.files)) for (const f of m.files) {
		if (f === null || typeof f !== "object") continue;
		const group = f;
		if (typeof group.path === "string" && group.path !== "" && Array.isArray(group.matches)) files.push({
			path: group.path,
			hits: group.matches.length
		});
	}
	else if (m.shape === "paths" && Array.isArray(m.paths)) {
		for (const p of m.paths) if (typeof p === "string" && p !== "") files.push({
			path: p,
			hits: 0
		});
	}
	return files.length > 0 ? files : null;
}
function opsOfCall(input) {
	const args = opBearingTool(input.tool) ? parseCallArgs(input.argsRaw) : null;
	const kind = kindOfCall(input.tool, args);
	if (kind === null) return [];
	const stamp = {
		seq: input.seq,
		kind,
		tool: input.tool,
		err: input.err === true,
		added: 0,
		removed: 0,
		path: "",
		...input.time !== void 0 ? { time: input.time } : {},
		...input.gone !== void 0 ? { gone: input.gone } : {},
		...input.parent !== void 0 ? { parent: input.parent } : {},
		...input.program !== void 0 ? { program: input.program } : {}
	};
	if (kind === "search") {
		const files = searchFilesOf(input.meta);
		if (files !== null) {
			const detail = searchDetailOf(args);
			const target = args !== null ? pathOfArgs(input.tool, args) : null;
			const narrowed = args !== null && typeof args.path === "string" && args.path !== "";
			return [...target !== null && !files.some((f) => f.path === target) ? [{
				...stamp,
				path: target,
				...narrowed && detail !== void 0 ? { detail } : {},
				...narrowed ? {} : { pattern: true }
			}] : [], ...files.map((f) => ({
				...stamp,
				path: f.path,
				...detail !== void 0 ? { detail } : {},
				...f.hits > 0 ? { hits: f.hits } : {}
			}))];
		}
	}
	if (args === null) return [];
	const path = pathOfArgs(input.tool, args);
	if (path === null) return [];
	const { added, removed } = deltaOf(input.tool, args);
	const narrowed = typeof args.path === "string" && args.path !== "";
	const detail = kind === "search" && narrowed ? searchDetailOf(args) : void 0;
	const read = kind === "read" ? readOf(input.meta, args) : void 0;
	return [{
		...stamp,
		path,
		added,
		removed,
		...detail !== void 0 ? { detail } : {},
		...read !== void 0 ? { read } : {},
		...kind === "search" && !narrowed ? { pattern: true } : {}
	}];
}
//#endregion
//#region src/integrations/metasteer-context/shared/commands.ts
function commandTool(tool) {
	if (tool === "bash" || tool === "pwsh" || tool === "run_code") return tool;
	return null;
}
function stringOf$1(value) {
	return typeof value === "string" && value !== "" ? value : void 0;
}
function commandArgsRecordOf(value) {
	if (typeof value === "string") return parseCallArgs(value);
	if (value !== null && typeof value === "object" && !Array.isArray(value)) return value;
	return null;
}
function commandArgsOf(tool, raw, maxChars) {
	const args = commandArgsRecordOf(raw);
	const cmd = tool === "run_code" ? stringOf$1(args?.code) : stringOf$1(args?.command);
	if (cmd === void 0) return null;
	const out = {
		cmd: cmd.length > maxChars ? cmd.slice(0, maxChars) : cmd,
		...cmd.length > maxChars ? { truncated: true } : {}
	};
	const description = stringOf$1(args?.description);
	if (description !== void 0) out.description = description;
	const workdir = stringOf$1(args?.workdir);
	if (workdir !== void 0) out.cwd = workdir;
	const timeoutMs = args?.timeoutMs;
	if (typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0) out.timeoutMs = timeoutMs;
	if (args?.run_in_background === true) out.background = true;
	const sandbox = stringOf$1(args?.sandbox_permissions);
	if (sandbox !== void 0) out.sandbox = sandbox;
	return out;
}
const PROMOTED_ACK = /* @__PURE__ */ new RegExp("(?:^|\\n)\\[still running after \\d+ms; moved to background job [^\\]\\n]+\\](?:\\nThe command keeps running in the background\\.[^\\n]*)?\\s*$");
function markersOfText(text) {
	const out = {};
	if (/(?:^|\n)started background job \S+\s*$/.test(text) || PROMOTED_ACK.test(text)) {
		out.backgroundAck = true;
		return out;
	}
	const signal = /(?:^|\n)\[killed by signal: ([^\]\n]+)\]\s*$/.exec(text) ?? /(?:^|\n)\[shell killed by signal: ([^\]\n]+)\](?=\n|$)/.exec(text);
	if (signal?.[1] !== void 0) out.signal = signal[1];
	else {
		const exit = /(?:^|\n)\[exit code: (\d+)\]\s*$/.exec(text) ?? /(?:^|\n)\[Command finished with exit code (\d+)\]\s*$/.exec(text) ?? /(?:^|\n)\[shell exited: code (\d+)\](?=\n|$)/.exec(text);
		if (exit?.[1] !== void 0) out.exit = Number(exit[1]);
		else if (/(?:^|\n)\[shell exited\](?=\n|$)/.test(text)) out.stopped = true;
	}
	if (/(?:^|\n)\[timed out after \d+ms\](?=\n|$)/.test(text)) out.timedOut = true;
	if (/(?:^|\n)\[Command timed out or OOM\](?=\n|$)/.test(text)) out.timedOut = true;
	if (/(?:^|\n)\[stopped: [^\]\n]+\](?=\n|$)/.test(text)) out.stopped = true;
	if (/(?:^|\n)\[sandbox: file access denied under [^\]\n]+\](?=\n|$)/.test(text)) out.denied = true;
	if (/(?:^|\n)\[output truncated; /.test(text)) out.truncated = true;
	if (/(?:^|\n)\[stderr\]\n/.test(text)) out.stderr = true;
	return out;
}
function exitOfJobDetail(detail) {
	if (typeof detail !== "string") return void 0;
	const match = /(?:^|;\s*)exit code: (\d+)\b/.exec(detail);
	return match?.[1] === void 0 ? void 0 : Number(match[1]);
}
function signalOfJobDetail(detail) {
	if (typeof detail !== "string") return void 0;
	return /(?:^|;\s*)signal: ([^;]+)/.exec(detail)?.[1]?.trim() || void 0;
}
function outcomeOfMarkers(markers, isError) {
	if (markers.signal !== void 0 || markers.stopped === true) return { status: "killed" };
	if (markers.exit !== void 0) return markers.exit === 0 ? {
		status: "completed",
		exit: 0
	} : {
		status: "failed",
		exit: markers.exit
	};
	if (markers.denied === true || markers.timedOut === true || isError) return { status: "failed" };
	return {
		status: "completed",
		exit: 0,
		exitInferred: true
	};
}
const BASH_WRAPPERS = /* @__PURE__ */ new Set([
	"env",
	"sudo",
	"doas",
	"command",
	"exec",
	"time",
	"nohup",
	"nice",
	"stdbuf",
	"timeout",
	"caffeinate",
	"noglob",
	"nocorrect"
]);
const WRAPPER_VALUE_FLAGS = {
	env: /* @__PURE__ */ new Set([
		"-u",
		"--unset",
		"-C",
		"--chdir",
		"-S",
		"--split-string"
	]),
	sudo: /* @__PURE__ */ new Set([
		"-u",
		"--user",
		"-g",
		"--group",
		"-p",
		"--prompt",
		"-C",
		"--close-from",
		"-D",
		"--chdir",
		"-h",
		"--host",
		"-r",
		"--role",
		"-t",
		"--type",
		"-U",
		"--other-user",
		"-R",
		"--chroot"
	]),
	doas: /* @__PURE__ */ new Set(["-u", "-C"]),
	nice: /* @__PURE__ */ new Set(["-n", "--adjustment"]),
	time: /* @__PURE__ */ new Set([
		"-f",
		"--format",
		"-o",
		"--output"
	]),
	timeout: /* @__PURE__ */ new Set([
		"-s",
		"--signal",
		"-k",
		"--kill-after"
	]),
	stdbuf: /* @__PURE__ */ new Set([
		"-i",
		"--input",
		"-o",
		"--output",
		"-e",
		"--error"
	]),
	caffeinate: /* @__PURE__ */ new Set(["-t", "-w"]),
	exec: /* @__PURE__ */ new Set(["-a"])
};
const WRAPPER_VALUE_LETTERS = /* @__PURE__ */ new Map([
	["sudo", /* @__PURE__ */ new Set([
		"u",
		"g",
		"p",
		"C",
		"D",
		"h",
		"r",
		"t",
		"U",
		"R"
	])],
	["doas", /* @__PURE__ */ new Set(["u", "C"])],
	["env", /* @__PURE__ */ new Set([
		"u",
		"C",
		"S"
	])],
	["nice", /* @__PURE__ */ new Set(["n"])],
	["timeout", /* @__PURE__ */ new Set(["s", "k"])],
	["stdbuf", /* @__PURE__ */ new Set([
		"i",
		"o",
		"e"
	])],
	["caffeinate", /* @__PURE__ */ new Set(["t", "w"])],
	["exec", /* @__PURE__ */ new Set(["a"])]
]);
const BASH_HEADS = /* @__PURE__ */ new Set([
	"[",
	"[[",
	"for",
	"if",
	"while",
	"until",
	"case",
	"do",
	"then",
	"else",
	"elif",
	"function",
	"select",
	"coproc",
	"done",
	"fi",
	"esac"
]);
const BASH_DECLARATIONS = /* @__PURE__ */ new Set([
	"export",
	"local",
	"declare",
	"readonly",
	"typeset"
]);
const PWSH_HEADS = /* @__PURE__ */ new Set([
	"if",
	"elseif",
	"else",
	"for",
	"foreach",
	"while",
	"do",
	"switch",
	"function",
	"filter",
	"param",
	"begin",
	"process",
	"end",
	"try",
	"catch",
	"finally",
	"trap",
	"return",
	"throw",
	"break",
	"continue",
	"using",
	"class",
	"enum"
]);
function readWord(text) {
	let i = 0;
	let word = "";
	while (i < text.length) {
		const c = text[i];
		if (c === "\"" || c === "'") {
			const quote = c;
			i++;
			while (i < text.length && text[i] !== quote) {
				if (quote === "\"" && text[i] === "\\" && i + 1 < text.length && /[\\$`"\n]/.test(text[i + 1])) {
					i++;
					word += text[i];
					i++;
					continue;
				}
				word += text[i];
				i++;
			}
			if (i < text.length) i++;
			continue;
		}
		if (c === "\\" && i + 1 < text.length && /\s/.test(text[i + 1])) {
			word += text[i + 1];
			i += 2;
			continue;
		}
		if (/\s/.test(c) || c === ";" || c === "&" || c === "|" || c === ")" || c === "}") break;
		word += c;
		i++;
	}
	return word === "" ? null : {
		word,
		end: i
	};
}
function scanParens(text, open) {
	let depth = 0;
	for (let i = open; i < text.length; i++) {
		const c = text[i];
		if (c === "\"" || c === "'") {
			const close = text.indexOf(c, i + 1);
			if (close === -1) return text.length;
			i = close;
			continue;
		}
		if (c === "(") depth++;
		else if (c === ")" && --depth === 0) return i + 1;
	}
	return text.length;
}
function readAssignment(text) {
	const head = /^([A-Za-z_][A-Za-z0-9_]*)\+?=/.exec(text);
	if (head === null) return null;
	const compound = head[0].includes("+");
	let i = head[0].length;
	const first = text[i];
	let value = null;
	if (first === "\"" || first === "'") {
		let j = i + 1;
		let raw = "";
		while (j < text.length && text[j] !== first) {
			if (first === "\"" && text[j] === "\\" && j + 1 < text.length && /[\\$`"\n]/.test(text[j + 1])) {
				j++;
				raw += text[j];
				j++;
				continue;
			}
			raw += text[j];
			j++;
		}
		i = j < text.length ? j + 1 : text.length;
		value = first === "'" || !/[$`]/.test(raw) ? raw : null;
	} else if (text.startsWith("$(", i)) i = scanParens(text, i + 1);
	else if (first === "`") {
		const end = text.indexOf("`", i + 1);
		i = end === -1 ? text.length : end + 1;
	} else if (first === "(") i = scanParens(text, i);
	else {
		const start = i;
		while (i < text.length && !/[\s;&|]/.test(text[i])) i++;
		const raw = text.slice(start, i);
		value = /[$`]/.test(raw) ? null : raw;
	}
	let tail = i;
	while (tail < text.length && !/[\s;&|]/.test(text[tail])) {
		const quote = text[tail];
		if (quote === "\"" || quote === "'") {
			const close = text.indexOf(quote, tail + 1);
			if (close === -1) {
				tail = text.length;
				break;
			}
			tail = close + 1;
			continue;
		}
		tail++;
	}
	if (tail > i) {
		i = tail;
		value = null;
	}
	return {
		name: head[1],
		value: compound ? null : value,
		end: i
	};
}
function readDeclaration(text, vars) {
	const first = readWord(text);
	if (first === null || !BASH_DECLARATIONS.has(first.word)) return null;
	let i = first.end;
	for (let guard = 0; guard < 16; guard++) {
		const ws = /^[ \t]+/.exec(text.slice(i));
		if (ws === null) break;
		i += ws[0].length;
		const tail = text.slice(i);
		if (tail === "" || /^[;|&#]/.test(tail)) break;
		const assigned = readAssignment(tail);
		if (assigned !== null) {
			vars.set(assigned.name, assigned.value);
			i += assigned.end;
			continue;
		}
		const word = readWord(tail);
		if (word === null) break;
		i += word.end;
	}
	return text.slice(i);
}
function trimRedirections(text) {
	let rest = text;
	for (let guard = 0; guard < 8; guard++) {
		const op = /^\s*(?:&>|[0-9]*[<>]+&?)\s*/.exec(rest);
		if (op === null) break;
		rest = rest.slice(op[0].length);
		const target = readWord(rest);
		if (target === null) break;
		rest = rest.slice(target.end);
	}
	return rest;
}
function readCdPrefix(text) {
	const head = /^cd[ \t]+/.exec(text);
	if (head === null) return null;
	const rest = text.slice(head[0].length);
	let at = 0;
	for (let guard = 0; guard < 4; guard++) {
		const flag = /^(?:-[PL@e]+|--)[ \t]+/.exec(rest.slice(at));
		if (flag === null) break;
		at += flag[0].length;
	}
	const dir = readWord(rest.slice(at));
	if (dir === null) return null;
	const tail = trimRedirections(rest.slice(at + dir.end));
	const sep = /^[ \t]*(?:&&|;|\r?\n)[ \t]*/.exec(tail);
	if (sep === null) return null;
	const next = tail.slice(sep[0].length);
	return next.trim() === "" ? null : next;
}
function readPwshCdPrefix(text) {
	const head = /^(?:cd|Set-Location|sl)\b[ \t]*/i.exec(text);
	if (head === null) return null;
	const rest = text.slice(head[0].length);
	let at = 0;
	for (let guard = 0; guard < 8; guard++) {
		const flag = /^-(?:Path|LiteralPath)[ \t]+|^-[A-Z]+[ \t]*/i.exec(rest.slice(at));
		if (flag === null) break;
		at += flag[0].length;
	}
	const dir = readWord(rest.slice(at));
	if (dir === null) return null;
	const tail = trimRedirections(rest.slice(at + dir.end));
	const sep = /^[ \t]*(?:;|&&|\r?\n)[ \t]*/.exec(tail);
	if (sep === null) return null;
	const next = tail.slice(sep[0].length);
	return next.trim() === "" ? null : next;
}
function readWrapper(text) {
	const first = readWord(text);
	if (first === null) return null;
	const name = normalizeProgram(first.word);
	if (!BASH_WRAPPERS.has(name)) return null;
	if (name === "command" && /^\s+-[A-Za-z]*[vV][A-Za-z]*\b/.test(text.slice(first.end))) return null;
	const valueLetters = WRAPPER_VALUE_LETTERS.get(name);
	let i = first.end;
	let duration = false;
	for (let guard = 0; guard < 24; guard++) {
		const ws = /^\s+/.exec(text.slice(i));
		if (ws === null) break;
		i += ws[0].length;
		const tail = text.slice(i);
		if (tail === "" || /^[;|&#]/.test(tail)) return null;
		if (/^--(?:\s|$)/.test(tail)) {
			i += 2;
			continue;
		}
		if (name === "env" || name === "sudo" || name === "doas") {
			const assigned = readAssignment(tail);
			if (assigned !== null) {
				i += assigned.end;
				continue;
			}
		}
		const flag = /^(-{1,2}[A-Za-z0-9][A-Za-z0-9_-]*)(?:=[^\s]+)?/.exec(tail);
		if (flag !== null) {
			i += flag[0].length;
			const long = flag[1].startsWith("--");
			const single = flag[1].length === 2;
			let takesValue = !flag[0].includes("=") && WRAPPER_VALUE_FLAGS[name]?.has(flag[1]);
			if (!long && !single && !flag[0].includes("=") && valueLetters !== void 0) {
				const letters = flag[1].slice(1);
				for (let k = 0; k < letters.length; k++) if (valueLetters.has(letters[k])) {
					takesValue = k === letters.length - 1;
					break;
				}
			}
			if (takesValue) {
				let space = 0;
				while (i + space < text.length && (text[i + space] === " " || text[i + space] === "	")) space++;
				const valueWord = readWord(text.slice(i + space));
				if (valueWord !== null) i += space + valueWord.end;
			}
			continue;
		}
		if (name === "timeout" && !duration) {
			const durationWord = readWord(tail);
			if (durationWord !== null) {
				i += durationWord.end;
				duration = true;
				continue;
			}
		}
		break;
	}
	const next = trimRedirections(text.slice(i)).trimStart();
	return next === "" || /^[;|&#]/.test(next) ? null : next;
}
function resolveBashWord(word, vars) {
	if (word === "" || word.startsWith("$(") || word.startsWith("`") || word.includes("`")) return null;
	const simple = /^\$([A-Za-z_][A-Za-z0-9_]*)$/.exec(word) ?? /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(word);
	if (simple !== null) return vars.get(simple[1]) ?? null;
	const prefixed = /^\$([A-Za-z_][A-Za-z0-9_]*)/.exec(word) ?? /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}/.exec(word);
	if (prefixed !== null) {
		const value = vars.get(prefixed[1]);
		const suffix = word.slice(prefixed[0].length);
		if (suffix.includes("$") || suffix.includes("`")) return null;
		if (value === void 0 || value === null) {
			const cut = Math.max(suffix.lastIndexOf("/"), suffix.lastIndexOf("\\"));
			const tail = cut >= 0 ? suffix.slice(cut + 1) : "";
			return tail === "" ? null : tail;
		}
		return value + suffix;
	}
	return word.includes("$") ? null : word;
}
function skipPwshStatement(text, from) {
	let depth = 0;
	for (let i = from; i < text.length; i++) {
		const c = text[i];
		if (c === "\"" || c === "'") {
			const close = text.indexOf(c, i + 1);
			if (close === -1) return text.length;
			i = close;
			continue;
		}
		if (c === "#") {
			const newline = text.indexOf("\n", i);
			if (newline === -1) return text.length;
			i = newline - 1;
			continue;
		}
		if (c === "(" || c === "[" || c === "{") depth++;
		else if (c === ")" || c === "]" || c === "}") {
			if (depth > 0) depth--;
		} else if (depth === 0 && (c === ";" || c === "\n")) return i;
	}
	return text.length;
}
const PWSH_ASSIGNMENT = /* @__PURE__ */ new RegExp("^\\s*(?:\\[[^\\]]+\\]\\s*)?\\$([A-Za-z_][A-Za-z0-9_]*(?:(?::[A-Za-z_][A-Za-z0-9_-]*)|(?:\\[[^\\]]*\\])|(?:\\.[A-Za-z_][A-Za-z0-9_]*))*)\\s*(?:\\+|-|\\*|\\/|%|\\?\\?)?=\\s*");
function readPwshAssignment(text) {
	const head = PWSH_ASSIGNMENT.exec(text);
	if (head === null) return null;
	const compound = /[-+*/%]=|\?\?=/.test(head[0]);
	const i = head[0].length;
	const first = text[i];
	let value = null;
	let end = i;
	if (first === "\"" || first === "'") {
		let j = i + 1;
		let raw = "";
		while (j < text.length && text[j] !== first) {
			if (first === "\"" && text[j] === "`" && j + 1 < text.length) {
				j++;
				raw += text[j];
				j++;
				continue;
			}
			raw += text[j];
			j++;
		}
		end = j < text.length ? j + 1 : text.length;
		value = first === "'" || !/[$`]/.test(raw) ? raw : null;
		const tail = text.slice(end);
		if (!/^[ \t]*(?:;|#|$)/.test(tail) && !/^[ \t]*\r?\n/.test(tail)) {
			end = skipPwshStatement(text, end);
			value = null;
		}
	} else end = skipPwshStatement(text, i);
	return {
		name: head[1],
		value: compound ? null : value,
		end
	};
}
function resolvePwshWord(word, vars) {
	if (word === "" || word.startsWith("$(")) return null;
	const scoped = /^\$([A-Za-z_][A-Za-z0-9_]*(?::[A-Za-z_][A-Za-z0-9_-]*)*)$/.exec(word) ?? /^\$\{([^}]+)\}$/.exec(word);
	if (scoped !== null) return vars.get(scoped[1].replace(/^\$/, "")) ?? null;
	const prefixed = /^\$([A-Za-z_][A-Za-z0-9_]*(?::[A-Za-z_][A-Za-z0-9_-]*)?)/.exec(word) ?? /^\$\{([^}]+)\}/.exec(word);
	if (prefixed !== null) {
		const name = prefixed[1].replace(/^\$/, "");
		const suffix = word.slice(prefixed[0].length);
		if (suffix.includes("$") || suffix.includes("`")) return null;
		const value = vars.get(name);
		if (value !== void 0 && value !== null) return value + suffix;
		const cut = Math.max(suffix.lastIndexOf("/"), suffix.lastIndexOf("\\"));
		const tail = cut >= 0 ? suffix.slice(cut + 1) : "";
		return tail === "" ? null : tail;
	}
	return word.includes("$") || word.includes("`") ? null : word;
}
function normalizeProgram(word) {
	let name = word.trim();
	const cut = Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\"));
	if (cut >= 0) name = name.slice(cut + 1);
	const dot = name.lastIndexOf(".");
	if (dot > 0 && /\.(?:exe|cmd|bat)$/i.test(name)) name = name.slice(0, dot);
	return name.trim();
}
function bashProgram(cmd, vars = /* @__PURE__ */ new Map()) {
	if (cmd.trim() === "") return "";
	let rest = cmd.trimStart();
	for (let guard = 0; guard < 32 && rest !== ""; guard++) {
		rest = rest.replace(/^[\s;&|]+/, "");
		if (rest === "") break;
		if (rest.startsWith("#")) {
			const newline = rest.indexOf("\n");
			if (newline === -1) break;
			rest = rest.slice(newline + 1);
			continue;
		}
		if (/^\\\r?\n/.test(rest)) {
			rest = rest.replace(/^\\\r?\n[ \t]*/, "");
			continue;
		}
		if (/^!\s/.test(rest)) {
			rest = rest.slice(1).trimStart();
			continue;
		}
		const unredirected = trimRedirections(rest);
		if (unredirected !== rest) {
			rest = unredirected.trimStart();
			if (rest === "") break;
			continue;
		}
		const cd = readCdPrefix(rest);
		if (cd !== null) {
			rest = cd;
			continue;
		}
		const declared = readDeclaration(rest, vars);
		if (declared !== null) {
			rest = declared;
			continue;
		}
		const assigned = readAssignment(rest);
		if (assigned !== null) {
			vars.set(assigned.name, assigned.value);
			rest = rest.slice(assigned.end).trimStart();
			continue;
		}
		const wrapped = readWrapper(rest);
		if (wrapped !== null) {
			rest = wrapped;
			continue;
		}
		break;
	}
	if (rest === "" || rest.startsWith("#")) return "shell";
	if (rest.startsWith("(") || rest.startsWith("{")) return "shell";
	const head = readWord(rest);
	if (head === null) return "shell";
	if (/^[A-Za-z_][A-Za-z0-9_-]*\($/.test(head.word) && rest.slice(head.end).startsWith(")")) return "shell";
	if (/^\s*\(\s*\)/.test(rest.slice(head.end))) return "shell";
	const word = resolveBashWord(head.word, vars);
	if (word === null || word === "") return "shell";
	const base = word.split("(")[0];
	if (BASH_HEADS.has(word) || BASH_HEADS.has(base)) return "shell";
	return normalizeProgram(word);
}
function pwshProgram(cmd, vars = /* @__PURE__ */ new Map()) {
	if (cmd.trim() === "") return "";
	let rest = cmd.trimStart();
	for (let guard = 0; guard < 32 && rest !== ""; guard++) {
		rest = rest.replace(/^[\s;]+/, "");
		if (rest === "") break;
		if (rest.startsWith("#")) {
			const newline = rest.indexOf("\n");
			if (newline === -1) break;
			rest = rest.slice(newline + 1);
			continue;
		}
		if (rest.startsWith("<#")) {
			const end = rest.indexOf("#>", 2);
			rest = end === -1 ? "" : rest.slice(end + 2).trimStart();
			continue;
		}
		const unredirected = trimRedirections(rest);
		if (unredirected !== rest) {
			rest = unredirected.trimStart();
			if (rest === "") break;
			continue;
		}
		const cd = readPwshCdPrefix(rest);
		if (cd !== null) {
			rest = cd;
			continue;
		}
		if (/^\s*\[[^\]]+\]::[A-Za-z_][A-Za-z0-9_.]*\s*(?:\+|-|\*|\/|%|\?\?)?=/.test(rest)) {
			rest = rest.slice(skipPwshStatement(rest, 0)).trimStart();
			continue;
		}
		const assigned = readPwshAssignment(rest);
		if (assigned !== null) {
			vars.set(assigned.name, assigned.value);
			rest = rest.slice(assigned.end).trimStart();
			continue;
		}
		break;
	}
	if (rest === "" || rest.startsWith("#")) return "pwsh";
	let invoked = false;
	const call = /^&\s*/.exec(rest);
	if (call !== null) {
		invoked = true;
		rest = rest.slice(call[0].length);
	} else {
		const dot = /^\.\s+/.exec(rest);
		if (dot !== null) {
			invoked = true;
			rest = rest.slice(dot[0].length);
		}
	}
	if (rest === "") return "pwsh";
	const quoted = rest.startsWith("\"") || rest.startsWith("'");
	const head = readWord(rest);
	if (head === null) return "pwsh";
	if (head.word.startsWith("(") || head.word.startsWith("[") || head.word.startsWith("{") || head.word.startsWith("@")) return "pwsh";
	const bareNumber = /^\d+(?:\.\d+)?(?:\.\.\d+(?:\.\d+)?)?$/.test(head.word);
	if (!invoked && (quoted || head.word.startsWith("$") || head.word.startsWith("!") || bareNumber || /^-(?:not|join|split)\b/i.test(head.word))) return "pwsh";
	const word = resolvePwshWord(head.word, vars);
	if (word === null || word === "") return "pwsh";
	const base = word.split("(")[0].toLowerCase();
	if (PWSH_HEADS.has(word.toLowerCase()) || PWSH_HEADS.has(base)) return "pwsh";
	return normalizeProgram(word);
}
function headProgramOf(cmd, dialect = "bash") {
	return programOfText(cmd, dialect);
}
function programOfCommand(tool, cmd) {
	if (tool === "run_code") return "run_code";
	const head = headProgramOf(cmd, tool);
	return head === "" ? tool === "pwsh" ? "pwsh" : "shell" : head;
}
const PROGRAM_SCAN_CHARS = 4096;
function commandProgramOf(tool, raw) {
	const cmdTool = commandTool(tool);
	if (cmdTool === null) return null;
	const parsed = commandArgsOf(cmdTool, raw, PROGRAM_SCAN_CHARS);
	return parsed === null ? null : programOfCommand(cmdTool, parsed.cmd);
}
function programOfText(text, dialect, vars = /* @__PURE__ */ new Map()) {
	return dialect === "pwsh" ? pwshProgram(text, vars) : bashProgram(text, vars);
}
//#endregion
//#region src/integrations/metasteer-context/host/foldCommands.ts
function findCommandIndex(commands, callId) {
	for (let i = commands.length - 1; i >= 0; i--) if (commands[i].call === callId) return i;
	return -1;
}
function resultTextsOf(blocks) {
	if (!Array.isArray(blocks)) return [];
	const texts = [];
	for (const block of blocks) {
		if (block === null || typeof block !== "object") continue;
		const text = block.text;
		if (typeof text === "string") texts.push(text);
	}
	return texts;
}
function tallyRun(st, rec) {
	const stats = { ...st.commandStats ?? {
		runs: 0,
		failed: 0,
		ms: 0,
		bg: 0
	} };
	stats.runs += 1;
	if (rec.status === "failed" || rec.status === "killed") stats.failed += 1;
	/* v8 ignore next 1 */
	if (rec.end !== void 0) stats.ms += Math.max(0, rec.end - rec.start);
	st.commandStats = stats;
}
function bumpBg(st) {
	st.commandStats = {
		...st.commandStats ?? {
			runs: 0,
			failed: 0,
			ms: 0,
			bg: 0
		},
		bg: (st.commandStats?.bg ?? 0) + 1
	};
}
function setCommand(st, index, next) {
	if (st.commands[index].status === "running" && next.status !== "running") tallyRun(st, next);
	st.commands[index] = next;
}
function resultPatchOf(texts, markers) {
	return {
		...texts.length > 0 ? { outChars: texts.reduce((n, t) => n + t.length, 0) } : {},
		...markers.truncated === true ? { outTruncated: true } : {},
		...markers.stderr === true ? { stderr: true } : {},
		...markers.timedOut === true ? { timedOut: true } : {},
		...markers.stopped === true ? { stopped: true } : {},
		...markers.denied === true ? { denied: true } : {},
		...markers.signal !== void 0 ? { signal: markers.signal } : {},
		...markers.exit !== void 0 ? { exit: markers.exit } : {}
	};
}
function commandRecordOf(input, headOnly = false) {
	const { parsed } = input;
	return {
		seq: input.seq,
		time: input.time,
		tool: input.tool,
		...headOnly ? {} : { cmd: parsed.cmd },
		...headOnly || parsed.truncated !== true ? {} : { cmdTruncated: true },
		...headOnly ? {} : parsed.description !== void 0 ? { description: parsed.description } : {},
		...headOnly ? {} : parsed.cwd !== void 0 ? { cwd: parsed.cwd } : {},
		...parsed.timeoutMs !== void 0 ? { timeoutMs: parsed.timeoutMs } : {},
		...parsed.background === true ? { background: true } : {},
		...parsed.sandbox !== void 0 ? { sandbox: parsed.sandbox } : {},
		...typeof input.turn === "number" ? { turn: input.turn } : {},
		...typeof input.step === "number" ? { step: input.step } : {},
		...input.codeMode === true ? { codeMode: true } : {},
		start: input.time,
		status: "running",
		err: false,
		call: input.call
	};
}
function jobCallIdOf(data) {
	const toolCall = data?.toolCall;
	if (toolCall === null || typeof toolCall !== "object") return void 0;
	const callId = toolCall.callId;
	return typeof callId === "string" ? callId : void 0;
}
function jobOutcomePatch(prev, status, finishedAt, detail) {
	const exit = exitOfJobDetail(detail);
	const signal = signalOfJobDetail(detail);
	const next = {
		...prev,
		end: finishedAt,
		status: status === "completed" ? exit !== void 0 && exit !== 0 ? "failed" : "completed" : status,
		...exit !== void 0 ? { exit } : {},
		...signal !== void 0 ? { signal } : {}
	};
	delete next.derived;
	delete next.exitInferred;
	return next;
}
function patchBufferedCommand(st, pending, callId, patch) {
	for (const root in pending) {
		const idx = pending[root].findIndex((r) => r.call === callId);
		if (idx < 0) continue;
		const list = [...pending[root]];
		list[idx] = patch(list[idx]);
		st.pendingCodeCmds = {
			...pending,
			[root]: list
		};
		return true;
	}
	return false;
}
//#endregion
//#region src/integrations/metasteer-context/host/foldState.ts
const SURFACE_CATS = [
	"user",
	"inject",
	"skill",
	"assistant",
	"tool"
];
function finiteOf(value) {
	return typeof value === "number" && Number.isFinite(value);
}
function slimSurfaceNode(node) {
	const slim = {
		seq: node.seq,
		cat: node.cat,
		tokens: node.tokens
	};
	if (node.reasoning !== void 0) slim.reasoning = node.reasoning;
	if (node.answerTokens !== void 0) slim.answerTokens = node.answerTokens;
	if (node.callTokens !== void 0) slim.callTokens = node.callTokens;
	if (node.imgs !== void 0) slim.imgs = node.imgs;
	if (node.tool !== void 0) slim.tool = node.tool;
	return slim;
}
function slimSurfaceVal(node) {
	if (node === null || typeof node !== "object") return void 0;
	const n = node;
	if (!finiteOf(n.seq) || !finiteOf(n.tokens)) return void 0;
	if (typeof n.cat !== "string" || !SURFACE_CATS.includes(n.cat)) return void 0;
	return slimSurfaceNode({
		seq: n.seq,
		cat: n.cat,
		tokens: n.tokens,
		...finiteOf(n.reasoning) ? { reasoning: n.reasoning } : {},
		...finiteOf(n.answerTokens) ? { answerTokens: n.answerTokens } : {},
		...finiteOf(n.callTokens) ? { callTokens: n.callTokens } : {},
		...finiteOf(n.imgs) ? { imgs: n.imgs } : {},
		...typeof n.tool === "string" ? { tool: n.tool } : {}
	});
}
function slimRequestVal(rec) {
	if (rec === null || typeof rec !== "object") return void 0;
	const r = rec;
	if (!finiteOf(r.time) || !finiteOf(r.seq) || !finiteOf(r.total)) return void 0;
	const slim = {
		time: r.time,
		seq: r.seq,
		total: r.total
	};
	if (finiteOf(r.turn)) slim.turn = r.turn;
	if (finiteOf(r.step)) slim.step = r.step;
	if (finiteOf(r.prompt)) slim.prompt = r.prompt;
	if (finiteOf(r.activeMs)) slim.activeMs = r.activeMs;
	return slim;
}
function sumsOf(value) {
	if (value === null || typeof value !== "object") return void 0;
	const sums = {
		user: 0,
		inject: 0,
		skill: 0,
		assistant: 0,
		tool: 0
	};
	for (const cat of SURFACE_CATS) {
		const n = value[cat];
		if (!finiteOf(n)) return void 0;
		sums[cat] = n;
	}
	return sums;
}
function deriveHeadState(val) {
	if (val === null || typeof val !== "object") return void 0;
	const prev = val;
	if (!Array.isArray(prev.surface) || !Array.isArray(prev.requests) || !Array.isArray(prev.commands) || !Array.isArray(prev.events)) return void 0;
	const sums = sumsOf(prev.sums);
	if (sums === void 0) return void 0;
	const surface = [];
	for (const node of prev.surface) {
		const slim = slimSurfaceVal(node);
		if (slim === void 0) return void 0;
		surface.push(slim);
	}
	const requests = [];
	for (const rec of prev.requests) {
		const slim = slimRequestVal(rec);
		if (slim === void 0) return void 0;
		requests.push(slim);
	}
	const commands = slimCommands(prev.commands);
	const pendingCodeCmds = slimPendingCommands(prev.pendingCodeCmds);
	const { pendingCodeCmds: _prevPending, ...rest } = prev;
	return {
		...rest,
		sums,
		surface,
		requests,
		commands,
		...pendingCodeCmds === void 0 ? {} : { pendingCodeCmds },
		spans: [],
		fileOps: [],
		archived: []
	};
}
function slimCommandRecord(rec) {
	const { cmd: _cmd, cmdTruncated: _cmdTruncated, description: _description, cwd: _cwd, ...rest } = rec;
	return rest;
}
function slimCommands(records) {
	const commands = [];
	if (!Array.isArray(records)) return commands;
	for (const rec of records) {
		if (rec === null || typeof rec !== "object") continue;
		commands.push(slimCommandRecord(rec));
	}
	return commands;
}
function slimPendingCommands(pending) {
	if (pending === null || typeof pending !== "object") return void 0;
	const slimmed = {};
	let count = 0;
	for (const [root, records] of Object.entries(pending)) {
		const slim = slimCommands(records);
		if (slim.length > 0) {
			slimmed[root] = slim;
			count += slim.length;
		}
	}
	return count > 0 ? slimmed : void 0;
}
function trimToLastTurns(requests, maxTurns) {
	let runs = 0;
	let start = requests.length;
	let prevTurn;
	for (let i = requests.length - 1; i >= 0; i--) {
		const turn = requests[i].turn;
		if (turn !== prevTurn) {
			if (runs >= maxTurns) break;
			runs++;
			prevTurn = turn;
		}
		start = i;
	}
	return requests.slice(start);
}
function countTurnRuns(requests) {
	let runs = 0;
	let prevTurn;
	for (const r of requests) if (r.turn !== prevTurn) {
		runs++;
		prevTurn = r.turn;
	}
	return runs;
}
function trimState(st, bounds) {
	st.turnRuns = st.turnRuns ?? countTurnRuns(st.requests);
	if (st.turnRuns > bounds.maxKeptTurns) {
		st.requests = trimToLastTurns(st.requests, bounds.maxKeptTurns);
		st.turnRuns = countTurnRuns(st.requests);
	}
	if (st.requests.length > bounds.maxRequestSteps) {
		st.requests = st.requests.slice(-bounds.maxRequestSteps);
		st.turnRuns = countTurnRuns(st.requests);
	}
	if (st.events.length > bounds.maxEvents) st.events = st.events.slice(-bounds.maxEvents);
	if (st.spans.length > TIMING_SPANS_MAX) st.spans = st.spans.slice(-TIMING_SPANS_MAX);
	if (st.fileOps.length > bounds.maxFileOps) {
		const drop = st.fileOps.length - bounds.maxFileOps;
		st.fileOpsFloor = Math.max(st.fileOpsFloor ?? 0, st.fileOps[drop - 1].seq);
		st.fileOps = st.fileOps.slice(drop);
	}
	if (st.commands.length > bounds.maxCommands) {
		let excess = st.commands.length - bounds.maxCommands;
		let floor = 0;
		const kept = [];
		for (const rec of st.commands) {
			if (excess > 0 && rec.status !== "running") {
				excess--;
				floor = Math.max(floor, rec.seq);
				continue;
			}
			kept.push(rec);
		}
		if (kept.length > bounds.maxCommands) {
			const extra = kept.length - bounds.maxCommands;
			for (const rec of kept.slice(0, extra)) floor = Math.max(floor, rec.seq);
			kept.splice(0, extra);
		}
		st.commandsFloor = Math.max(st.commandsFloor ?? 0, floor);
		st.commands = kept;
	}
	if (st.archived.length > 0) {
		let drop = 0;
		const oldestReq = st.requests.length > 0 ? st.requests[0].seq : void 0;
		if (oldestReq !== void 0) while (drop < st.archived.length && (st.archived[drop].gone ?? Infinity) <= oldestReq) drop++;
		if (st.archived.length - drop > bounds.maxArchiveNodes) drop = st.archived.length - bounds.maxArchiveNodes;
		if (drop > 0) {
			const floor = st.archived[drop - 1].gone;
			if (floor !== void 0) st.archiveFloor = Math.max(st.archiveFloor ?? 0, floor);
			st.archived = st.archived.slice(drop);
		}
	}
}
const TIMING_SPANS_MAX = 2e3;
function createTimelineState() {
	return {
		surface: [],
		sums: {
			user: 0,
			inject: 0,
			skill: 0,
			assistant: 0,
			tool: 0
		},
		assistantReasoning: 0,
		assistantAnswerTokens: 0,
		assistantCallTokens: 0,
		systemTokens: 0,
		toolsTokens: 0,
		requests: [],
		turnRuns: 0,
		events: [],
		archived: [],
		callNames: {},
		fileOps: [],
		commands: [],
		spans: []
	};
}
//#endregion
//#region src/integrations/metasteer-context/shared/providers.ts
const MODELS_DEV_PROVIDER_IDS = {
	"deepseek-official": "deepseek",
	"deepseek-account": "deepseek",
	"kimi-coding": "moonshotai",
	"minimax-cn": "minimax",
	"zai-coding-cn": "zhipuai",
	"claude": "anthropic",
	"codex": "openai",
	"fireworks": "fireworks-ai",
	"together": "togetherai",
	"vercel-ai-gateway": "vercel",
	"kimi-code-plan-global": "moonshotai",
	"kimi-code-plan-cn": "moonshotai-cn",
	"zai-coding-plan": "zai",
	"zhipuai-coding-plan": "zhipuai",
	"xiaomi-token-plan-ams": "xiaomi",
	"xiaomi-token-plan-cn": "xiaomi",
	"xiaomi-token-plan-sgp": "xiaomi",
	"minimax-coding-plan": "minimax",
	"minimax-cn-coding-plan": "minimax-cn"
};
function modelsDevProviderOf(dshProviderId) {
	return MODELS_DEV_PROVIDER_IDS[dshProviderId] ?? dshProviderId;
}
function isDeepSeekProvider(dshProviderId) {
	return modelsDevProviderOf(dshProviderId) === "deepseek";
}
//#endregion
//#region src/integrations/metasteer-context/host/foldMetering.ts
function tokenCountOf(value) {
	if (typeof value === "number") return Number.isFinite(value) ? Math.max(0, Math.round(value)) : null;
	if (typeof value === "string" && value.trim() !== "") {
		const parsed = Number(value);
		return Number.isFinite(parsed) ? Math.max(0, Math.round(parsed)) : null;
	}
	return null;
}
const BEIJING_OFFSET_MS = 288e5;
function isBeijingPeak(time) {
	const at = new Date(time + BEIJING_OFFSET_MS);
	const day = at.getUTCDay();
	if (day === 0 || day === 6) return false;
	const h = at.getUTCHours();
	return h >= 9 && h < 12 || h >= 14 && h < 18;
}
function addBilledUsage(prev, provider, model, time, usage) {
	const period = isDeepSeekProvider(provider) && !isBeijingPeak(time) ? "off" : "peak";
	const models = prev?.[provider] ?? {};
	const periods = models[model] ?? {};
	const b = periods[period] ?? {
		uncached: 0,
		cacheRead: 0,
		cacheWrite: 0,
		output: 0
	};
	const nextPeriods = { ...periods };
	nextPeriods[period] = {
		uncached: b.uncached + usage.uncached,
		cacheRead: b.cacheRead + usage.cacheRead,
		cacheWrite: b.cacheWrite + usage.cacheWrite,
		output: b.output + usage.output
	};
	const nextModels = {
		...models,
		[model]: nextPeriods
	};
	return {
		...prev ?? {},
		[provider]: nextModels
	};
}
function copyCostUsage(cost) {
	const copy = {};
	for (const provider in cost) {
		const models = {};
		for (const model in cost[provider]) {
			const periods = cost[provider][model];
			const modelCopy = {};
			if (periods.peak !== void 0) modelCopy.peak = { ...periods.peak };
			if (periods.off !== void 0) modelCopy.off = { ...periods.off };
			models[model] = modelCopy;
		}
		copy[provider] = models;
	}
	return copy;
}
function accumulateCost(st, time, usage) {
	const model = st.model;
	if (model === void 0) return;
	st.cost = addBilledUsage(st.cost, st.provider ?? "", model, time, usage);
}
const TOOL_TIMING_CAP = 16;
const DECODE_KINDS = [
	"reasoning",
	"text",
	"toolarg"
];
function durOf(from, to) {
	if (!Number.isFinite(from) || !Number.isFinite(to)) return 0;
	return Math.max(0, to - from);
}
function ensureTiming(st) {
	if (st.timing === void 0) st.timing = {
		wallMs: 0,
		ttftMs: 0,
		genMs: 0,
		calls: 0,
		toolsMs: 0,
		toolBusyMs: 0,
		toolCalls: 0,
		tools: {}
	};
	return st.timing;
}
const DECODE_FIELDS = {
	reasoning: {
		ms: "reasoningMs",
		n: "reasoningBlocks"
	},
	text: {
		ms: "textMs",
		n: "textBlocks"
	},
	toolarg: {
		ms: "toolArgMs",
		n: "toolArgBlocks"
	}
};
function addDecode(timing, kind, ms, blocks) {
	const field = DECODE_FIELDS[kind];
	if (ms > 0) timing[field.ms] = (timing[field.ms] ?? 0) + ms;
	if (blocks > 0) timing[field.n] = (timing[field.n] ?? 0) + blocks;
}
function bumpToolTotals(timing, name, ms) {
	if (name === "__proto__") return;
	if (!Object.hasOwn(timing.tools, name)) {
		if (Object.keys(timing.tools).length >= TOOL_TIMING_CAP) {
			let minKey = "";
			let minMs = Infinity;
			for (const k in timing.tools) if (timing.tools[k].ms < minMs) {
				minMs = timing.tools[k].ms;
				minKey = k;
			}
			const kept = {};
			for (const k in timing.tools) if (k !== minKey) kept[k] = timing.tools[k];
			timing.tools = kept;
		}
		timing.tools[name] = {
			calls: 1,
			ms
		};
		return;
	}
	const cur = timing.tools[name];
	timing.tools[name] = {
		calls: cur.calls + 1,
		ms: cur.ms + ms
	};
}
function idleGapWindows(beats, from, to, zoneStart) {
	const windows = [];
	let prev = from;
	for (const t of beats) {
		if (!(t > prev) || !Number.isFinite(t)) continue;
		if (t >= to) break;
		pushIdleGap(windows, prev, t, zoneStart);
		prev = t;
	}
	pushIdleGap(windows, prev, to, zoneStart);
	return windows;
}
function pushIdleGap(windows, from, to, zoneStart) {
	const idleFrom = Math.max(from, zoneStart);
	if (Number.isFinite(idleFrom) && to - idleFrom >= 12e4) windows.push({
		start: idleFrom,
		end: to
	});
}
function mergeWindows(list) {
	const sorted = list.filter((w) => Number.isFinite(w.start) && Number.isFinite(w.end) && w.end > w.start).sort((a, b) => a.start - b.start || a.end - b.end);
	const out = [];
	for (const window of sorted) {
		const last = out.at(-1);
		if (last !== void 0 && window.start <= last.end) {
			if (window.end > last.end) last.end = window.end;
			continue;
		}
		out.push({ ...window });
	}
	return out;
}
function carveWindows(out, kind, from, to, idle) {
	if (!(to > from)) return 0;
	let cursor = from;
	let carved = 0;
	for (const window of idle) {
		if (window.end <= cursor) continue;
		if (window.start >= to) break;
		const a = Math.max(cursor, window.start);
		if (a > cursor) out.push({
			kind,
			start: cursor,
			end: a
		});
		const b = Math.min(to, window.end);
		carved += b - a;
		cursor = Math.max(cursor, b);
		if (cursor >= to) break;
	}
	if (to > cursor) out.push({
		kind,
		start: cursor,
		end: to
	});
	return carved;
}
//#endregion
//#region src/integrations/metasteer-context/host/foldWire.ts
function serveCommand(rec) {
	const copy = { ...rec };
	delete copy.call;
	return copy;
}
function headFieldsOf(state) {
	const surfaceTotal = state.sums.user + state.sums.inject + state.sums.skill + state.sums.assistant + state.sums.tool;
	let images = 0;
	let toolCalls = 0;
	for (const node of state.surface) {
		if (node.imgs !== void 0) images += node.imgs;
		if (node.cat === "tool" || node.cat === "skill" && node.tool !== void 0) toolCalls++;
	}
	const result = {
		ok: true,
		...state.model !== void 0 ? { model: state.model } : {},
		...state.provider !== void 0 ? { provider: state.provider } : {},
		...state.reasoningEffort !== void 0 ? { reasoningEffort: state.reasoningEffort } : {},
		...state.contextWindow !== void 0 ? { contextWindow: state.contextWindow } : {},
		...state.maxOutputTokens !== void 0 ? { maxOutputTokens: state.maxOutputTokens } : {},
		current: {
			system: state.systemTokens,
			tools: state.toolsTokens,
			user: state.sums.user,
			inject: state.sums.inject,
			skill: state.sums.skill,
			assistant: state.sums.assistant,
			assistantReasoning: state.assistantReasoning,
			assistantAnswerTokens: state.assistantAnswerTokens,
			assistantCallTokens: state.assistantCallTokens,
			tool: state.sums.tool,
			total: surfaceTotal + state.systemTokens + state.toolsTokens
		},
		images,
		toolCalls,
		humanInputs: state.humanInputs ?? 0,
		answers: state.answers ?? 0,
		...state.lastUser !== void 0 ? { lastUser: state.lastUser } : {},
		...state.generatedReasoning !== void 0 ? { generatedReasoning: state.generatedReasoning } : {},
		...state.generatedAnswerTokens !== void 0 ? { generatedAnswerTokens: state.generatedAnswerTokens } : {},
		...state.generatedCallTokens !== void 0 ? { generatedCallTokens: state.generatedCallTokens } : {},
		requests: [],
		events: [],
		nodes: [],
		droppedNodes: 0,
		archive: []
	};
	if (state.cost !== void 0) result.cost = copyCostUsage(state.cost);
	if (state.timing !== void 0) {
		const tools = {};
		for (const k in state.timing.tools) tools[k] = { ...state.timing.tools[k] };
		result.timing = {
			...state.timing,
			tools
		};
	}
	if (state.systems !== void 0 && state.systems.length > 0) result.systems = state.systems.map((n) => ({ ...n }));
	return result;
}
function detailCollectionsOf(state, bounds) {
	const result = {
		requests: state.requests.filter((r) => typeof r.system === "number").map((r) => ({ ...r })),
		events: state.events.map((e) => ({ ...e })),
		nodes: [],
		droppedNodes: 0,
		archive: state.archived.map((n) => ({ ...n })),
		fileOps: state.fileOps.map((o) => ({ ...o })),
		...state.fileOpsFloor !== void 0 ? { fileOpsFloor: state.fileOpsFloor } : {},
		commands: state.commands.map(serveCommand),
		...state.commandsFloor !== void 0 ? { commandsFloor: state.commandsFloor } : {},
		...state.commandStats !== void 0 ? { commandStats: { ...state.commandStats } } : {},
		spans: state.spans.map((s) => ({ ...s }))
	};
	const overflowCount = Math.max(0, state.surface.length - bounds.maxNodes);
	const overflow = state.surface.slice(0, overflowCount);
	const tail = state.surface.slice(overflowCount);
	const pinned = overflow.filter((n) => n.cat === "inject" || n.cat === "skill");
	result.nodes = pinned.length > 0 ? [...pinned, ...tail] : tail;
	result.droppedNodes = overflowCount - pinned.length;
	if (result.droppedNodes > 0) {
		let floor = 0;
		for (const n of overflow) if (n.cat !== "inject" && n.cat !== "skill") floor = Math.max(floor, n.seq);
		result.surfaceFloor = floor;
	}
	if (state.archiveFloor !== void 0) result.archiveFloor = state.archiveFloor;
	const requests = result.requests;
	const events = result.events;
	let ri = 0;
	for (const ev of events) {
		while (ri < requests.length && requests[ri].seq <= ev.seq) ri++;
		const next = requests.at(ri);
		const prev = ri > 0 ? requests.at(ri - 1) : void 0;
		if (next !== void 0 && typeof next.turn === "number" && typeof next.step === "number") {
			ev.turn = next.turn;
			ev.step = next.step;
		}
		if (prev !== void 0 && typeof prev.turn === "number" && typeof prev.step === "number") {
			ev.fromTurn = prev.turn;
			ev.fromStep = prev.step;
		}
	}
	return result;
}
function buildTimelineHead(state) {
	const result = headFieldsOf(state);
	const turns = /* @__PURE__ */ new Set();
	for (const r of state.requests) turns.add(r.turn ?? 0);
	let injects = 0;
	let compactions = 0;
	let prunes = 0;
	const skills = /* @__PURE__ */ new Set();
	for (const e of state.events) {
		if (e.kind === "inject") injects++;
		else if (e.kind === "compaction") compactions++;
		else if (e.kind === "prune") prunes++;
		if (e.sub === "skill" && typeof e.name === "string" && e.name !== "") skills.add(e.name);
	}
	result.counts = {
		turns: turns.size,
		steps: state.requests.length,
		injects,
		compactions,
		prunes,
		skills: skills.size
	};
	const last = state.requests.at(-1);
	if (last !== void 0) result.last = {
		seq: last.seq,
		total: last.total,
		...typeof last.prompt === "number" ? { prompt: last.prompt } : {}
	};
	result.detailRev = state.detailRev ?? 0;
	return result;
}
function buildTimelineDetail(state, bounds) {
	return {
		rev: state.detailRev ?? 0,
		head: buildTimelineHead(state),
		...detailCollectionsOf(state, bounds)
	};
}
function buildTimelineView(state, bounds) {
	return {
		...headFieldsOf(state),
		...detailCollectionsOf(state, bounds)
	};
}
//#endregion
//#region src/integrations/metasteer-context/host/fold.ts
function categoryOf(type, message) {
	if (type === "assistant/message") return "assistant";
	if (type === "tool/result") return "tool";
	if (type === "developer/message") return "inject";
	const kind = message?.source?.kind;
	if (kind === "skill-invocation" || kind === "skill-catalog") return "skill";
	if (isInjection(message?.source)) return "inject";
	return "user";
}
function bumpDetailRev(st) {
	st.detailRev = (st.detailRev ?? 0) + 1;
}
const SYSTEM_NODES_MAX = 8;
function systemTokensOf(systems) {
	for (let i = systems.length - 1; i >= 0; i--) if (systems[i].tokens > 0) return systems[i].tokens;
	return 0;
}
function pushSystem(st, node) {
	const systems = [...st.systems ?? [], node];
	st.systems = systems.length > SYSTEM_NODES_MAX ? systems.slice(-8) : systems;
	st.systemTokens = systemTokensOf(st.systems);
}
const PENDING_CODE_OPS_MAX = 200;
const PENDING_CODE_CMDS_MAX = 200;
function argsRawOf(value) {
	if (typeof value === "string") return value;
	if (value === void 0 || value === null) return void 0;
	try {
		return JSON.stringify(value);
	} catch {
		return;
	}
}
function pushFileOps(st, ops, bounds) {
	if (bounds.headOnly === true) return;
	for (const op of ops) st.fileOps.push(op);
}
function bufferCodeOps(st, rootCallId, ops) {
	const pending = st.pendingCodeOps ?? {};
	let total = 0;
	for (const k in pending) total += pending[k].length;
	if (total + ops.length > PENDING_CODE_OPS_MAX) return;
	st.pendingCodeOps = {
		...pending,
		[rootCallId]: [...pending[rootCallId] ?? [], ...ops]
	};
}
function archiveRemoved(st, removed, goneSeq, bounds) {
	if (bounds.headOnly === true) return;
	for (const n of removed) st.archived.push({
		...n,
		gone: goneSeq
	});
}
function applyLiveSubsets(st, node, sign) {
	if (node.reasoning !== void 0) st.assistantReasoning += sign * node.reasoning;
	if (node.answerTokens !== void 0) st.assistantAnswerTokens += sign * node.answerTokens;
	if (node.callTokens !== void 0) st.assistantCallTokens += sign * node.callTokens;
}
function surfaceNodeOf(node, bounds) {
	return bounds.headOnly === true ? slimSurfaceNode(node) : node;
}
function removeSurfaceSeqs(st, claimed, goneSeq, bounds) {
	if (claimed.size === 0) return [];
	const kept = [];
	const removed = [];
	for (const n of st.surface) if (claimed.has(n.seq)) {
		st.sums[n.cat] -= n.tokens;
		applyLiveSubsets(st, n, -1);
		removed.push(n);
	} else kept.push(n);
	archiveRemoved(st, removed, goneSeq, bounds);
	st.surface = kept;
	return removed;
}
function messageOf$2(data) {
	const message = data?.message;
	return message !== null && typeof message === "object" ? message : null;
}
function firstFullText(blocks) {
	if (!Array.isArray(blocks)) return "";
	for (const item of blocks) {
		if (item === null || typeof item !== "object") continue;
		const block = item;
		if (block.type === "text" && typeof block.text === "string" && block.text !== "") return block.text;
	}
	return "";
}
function skillNameOf(msg) {
	const match = firstFullText(msg !== null && typeof msg === "object" ? msg.content : void 0).match(/<skill_content\s+name="([^"]+)"/);
	return match === null ? "" : match[1];
}
function applySurface(st, ev, type, message, bounds) {
	const cat = categoryOf(type, message ?? void 0);
	const node = {
		seq: ev.seq,
		time: ev.time,
		cat,
		tokens: estimateMessage(message, type === "assistant/message" || type === "developer/message")
	};
	if (cat === "assistant") {
		const reasoning = estimateReasoningTokens(message?.content);
		if (reasoning > 0) node.reasoning = reasoning;
		const answers = estimateAnswerTokens(message?.content);
		if (answers > 0) node.answerTokens = answers;
		const calls = estimateCallTokens(message?.content);
		if (calls > 0) node.callTokens = calls;
	}
	const imgs = imageCountOf(message?.content);
	if (imgs > 0) node.imgs = imgs;
	const source = message?.source;
	const form = source?.form;
	if (typeof form === "string") node.form = form;
	if (type === "assistant/message") {
		const text = firstText(message?.content);
		if (text !== "") node.text = text;
		else {
			const names = toolCallNames(message?.content);
			if (names.length > 0) node.calls = names.slice(0, 3);
		}
	} else if (type === "tool/result") {
		const srcId = source?.callId;
		const toolEntry = typeof srcId === "string" && Object.hasOwn(st.callNames, srcId) ? st.callNames[srcId] : void 0;
		if (toolEntry !== void 0) {
			node.tool = toolEntry.name;
			const timing = ensureTiming(st);
			const dur = durOf(toolEntry.start, ev.time);
			timing.toolsMs += dur;
			timing.toolCalls += 1;
			bumpToolTotals(timing, toolEntry.name, dur);
			if (st.stepStart !== void 0) st.stepSpans = [...st.stepSpans ?? [], {
				kind: "tools",
				start: toolEntry.start,
				end: ev.time
			}];
		}
		if (typeof srcId === "string") {
			const kept = {};
			for (const k in st.callNames) if (k !== srcId) kept[k] = st.callNames[k];
			st.callNames = kept;
		}
		if (message?.isError === true) node.err = true;
	} else if (source?.kind === "skill-invocation") node.skill = typeof source.name === "string" ? source.name : "?";
	else if (source?.kind === "plugin") {
		if (source.form === "notice" && typeof source.summary === "string") node.text = source.summary;
		else if (source.form === "snapshot" && Array.isArray(source.sections)) node.text = source.sections.map((s) => s?.name).filter(Boolean).join(", ").slice(0, 80);
		else {
			const ptext = firstText(message?.content);
			if (ptext !== "") node.text = ptext;
		}
	} else {
		const utext = firstText(message?.content);
		if (utext !== "") node.text = utext;
	}
	const shadowedSeqs = st.pendingShadowedSeqs;
	const shadowEventSeq = st.pendingShadowEventSeq;
	delete st.pendingShadowedSeqs;
	delete st.pendingShadowEventSeq;
	const op = replaceRangeOf(ev.surfaceOp);
	if (op !== null) {
		if (Array.isArray(shadowedSeqs) && shadowedSeqs.length > 0) {
			const removed = removeSurfaceSeqs(st, new Set(shadowedSeqs), ev.seq, bounds);
			st.sums[cat] += node.tokens;
			applyLiveSubsets(st, node, 1);
			st.surface.push(surfaceNodeOf(node, bounds));
			if (shadowEventSeq !== void 0) {
				const removedSum = removed.reduce((sum, n) => sum + n.tokens, 0);
				const i = st.events.findIndex((e) => e.seq === shadowEventSeq);
				if (i >= 0) st.events[i] = {
					...st.events[i],
					tokens: Math.max(0, removedSum - node.tokens)
				};
			}
			return node;
		}
		let si = -1;
		let ei = -1;
		for (let i = 0; i < st.surface.length; i++) {
			if (si < 0 && st.surface[i].seq === op.start) si = i;
			if (st.surface[i].seq === op.end) {
				ei = i;
				break;
			}
		}
		if (si >= 0 && ei >= si) {
			const removed = st.surface.splice(si, ei - si + 1, surfaceNodeOf(node, bounds));
			archiveRemoved(st, removed, ev.seq, bounds);
			for (const r of removed) {
				st.sums[r.cat] -= r.tokens;
				applyLiveSubsets(st, r, -1);
			}
			st.sums[cat] += node.tokens;
			applyLiveSubsets(st, node, 1);
			return node;
		}
	}
	st.surface.push(surfaceNodeOf(node, bounds));
	st.sums[cat] += node.tokens;
	applyLiveSubsets(st, node, 1);
	return node;
}
const ASK_USER_TOOL = "ask_user_question";
const CLONE_ALL = [
	"surface",
	"sums",
	"requests",
	"events",
	"archived",
	"callNames",
	"fileOps",
	"timing",
	"commands"
];
const STEP_BEATS_MAX = 1024;
function applyTimeline(state, event, bounds) {
	if (state.stepStart === void 0 || state.stepBeatsFull === true || !Number.isFinite(event.time) || event.time < 0) return applyTimelineEvent(state, event, bounds);
	const beats = state.stepBeats;
	const next = beats !== void 0 && beats.length >= STEP_BEATS_MAX ? {
		...state,
		stepBeats: [],
		stepBeatsFull: true
	} : {
		...state,
		stepBeats: [...beats ?? [], event.time]
	};
	const applied = applyTimelineEvent(next, event, bounds);
	return applied === next ? state : applied;
}
function applyTimelineEvent(state, event, bounds) {
	let st;
	const ensure = (keys = CLONE_ALL) => {
		st = { ...state };
		for (const key of keys) if (key === "surface") st.surface = [...state.surface];
		else if (key === "sums") st.sums = { ...state.sums };
		else if (key === "requests") st.requests = [...state.requests];
		else if (key === "events") st.events = [...state.events];
		else if (key === "archived") st.archived = [...state.archived];
		else if (key === "callNames") st.callNames = { ...state.callNames };
		else if (key === "fileOps") st.fileOps = [...state.fileOps];
		else if (key === "commands") st.commands = [...state.commands];
		else if (state.timing !== void 0) st.timing = {
			...state.timing,
			tools: { ...state.timing.tools }
		};
		return st;
	};
	const data = event.data;
	try {
		switch (event.type) {
			case "request/header": {
				const header = data?.header ?? {};
				const tools = Array.isArray(header.tools) ? header.tools : [];
				const s = ensure(["events"]);
				s.toolsTokens = estimateToolsTotal(tools);
				if (header.config && typeof header.config.model === "string") s.model = header.config.model;
				if (header.config && typeof header.config.provider === "string") s.provider = header.config.provider;
				if (header.config && typeof header.config.reasoningEffort === "string" && header.config.reasoningEffort !== "") s.reasoningEffort = header.config.reasoningEffort;
				else delete s.reasoningEffort;
				const maxOutputTokens = header.config?.maxTokens;
				if (typeof maxOutputTokens === "number" && Number.isFinite(maxOutputTokens) && maxOutputTokens > 0) s.maxOutputTokens = maxOutputTokens;
				else delete s.maxOutputTokens;
				if ((data?.reason === "change" || data?.reason === "resume") && s.model && s.lastModel && s.model !== s.lastModel) {
					s.events.push({
						seq: event.seq,
						time: event.time,
						kind: "model",
						from: s.lastModel,
						to: s.model
					});
					bumpDetailRev(s);
				}
				if (s.model) s.lastModel = s.model;
				break;
			}
			case "system/message": {
				const s = ensure([
					"surface",
					"sums",
					"archived"
				]);
				delete s.pendingShadowedSeqs;
				delete s.pendingShadowEventSeq;
				const op = replaceRangeOf(event.surfaceOp);
				if (op !== null) {
					s.systems = (s.systems ?? []).filter((n) => n.seq < op.start || n.seq > op.end);
					const claimed = /* @__PURE__ */ new Set();
					for (const n of s.surface) if (n.seq >= op.start && n.seq <= op.end) claimed.add(n.seq);
					if (removeSurfaceSeqs(s, claimed, event.seq, bounds).length > 0) bumpDetailRev(s);
				}
				pushSystem(s, {
					seq: event.seq,
					time: event.time,
					tokens: estimateSystemContent(messageOf$2(data)?.content)
				});
				break;
			}
			case "request/context": {
				const s = ensure([]);
				if (data && typeof data.contextWindow === "number") s.contextWindow = data.contextWindow;
				if (data && typeof data.model === "string") s.model = data.model;
				if (data && typeof data.provider === "string") s.provider = data.provider;
				break;
			}
			case "tool/call":
				if (data && typeof data.callId === "string" && typeof data.name === "string") {
					const cmdTool = commandTool(data.name);
					const s = ensure(cmdTool === null ? ["callNames"] : ["callNames", "commands"]);
					const argsRaw = rawArgsNeeded(data.name) ? argsRawOf(data.arguments) : void 0;
					if (data.callId !== "__proto__") s.callNames[data.callId] = {
						name: data.name,
						start: event.time,
						...argsRaw !== void 0 ? { argsRaw } : {}
					};
					if (cmdTool !== null) {
						const parsed = commandArgsOf(cmdTool, data.arguments, bounds.maxCommandChars);
						if (parsed !== null) {
							s.commands.push(commandRecordOf({
								seq: event.seq,
								time: event.time,
								tool: cmdTool,
								parsed,
								turn: data.turn,
								step: data.step,
								call: data.callId
							}, bounds.headOnly === true));
							if (parsed.background === true) bumpBg(s);
							bumpDetailRev(s);
						}
					}
				}
				break;
			case "job/registered": {
				const callId = jobCallIdOf(data);
				const startedAt = data?.startedAt;
				if (callId === void 0 || typeof startedAt !== "number" || !Number.isFinite(startedAt)) return state;
				const index = findCommandIndex(state.commands, callId);
				if (index >= 0) {
					const s = ensure(["commands"]);
					s.commands[index] = {
						...s.commands[index],
						start: startedAt
					};
					bumpDetailRev(s);
					break;
				}
				if (state.pendingCodeCmds === void 0) return state;
				if (!patchBufferedCommand(ensure([]), state.pendingCodeCmds, callId, (rec) => ({
					...rec,
					start: startedAt
				}))) return state;
				break;
			}
			case "job/settled": {
				const callId = jobCallIdOf(data);
				const finishedAt = data?.finishedAt;
				const status = data?.status;
				if (callId === void 0 || typeof finishedAt !== "number" || !Number.isFinite(finishedAt)) return state;
				if (status !== "completed" && status !== "killed" && status !== "failed") return state;
				const index = findCommandIndex(state.commands, callId);
				if (index >= 0) {
					const s = ensure(["commands"]);
					setCommand(s, index, jobOutcomePatch(s.commands[index], status, finishedAt, data?.detail));
					bumpDetailRev(s);
					break;
				}
				const pendingCmds = state.pendingCodeCmds;
				if (pendingCmds === void 0) return state;
				if (!patchBufferedCommand(ensure([]), pendingCmds, callId, (rec) => jobOutcomePatch(rec, status, finishedAt, data?.detail))) return state;
				break;
			}
			case "tool/ptc-dispatch-start": {
				const rootCallId = data?.rootCallId;
				const subCallId = data?.subCallId;
				const cmdTool = commandTool(typeof data?.name === "string" ? data.name : void 0);
				if (typeof rootCallId !== "string" || typeof subCallId !== "string" || cmdTool === null) return state;
				const parsed = commandArgsOf(cmdTool, data?.arguments, bounds.maxCommandChars);
				if (parsed === null) return state;
				const pending = state.pendingCodeCmds ?? {};
				let total = 0;
				for (const k in pending) total += pending[k].length;
				if (total + 1 > PENDING_CODE_CMDS_MAX) return state;
				const rec = commandRecordOf({
					seq: event.seq,
					time: event.time,
					tool: cmdTool,
					parsed,
					codeMode: true,
					call: subCallId
				}, bounds.headOnly === true);
				const s = ensure([]);
				if (parsed.background === true) bumpBg(s);
				s.pendingCodeCmds = {
					...pending,
					[rootCallId]: [...pending[rootCallId] ?? [], rec]
				};
				break;
			}
			case "tool/ptc-dispatch": {
				const rootCallId = data?.rootCallId;
				const name = data?.name;
				if (typeof rootCallId === "string" && typeof name === "string") {
					const subCallId = data?.subCallId;
					const bufferedCmds = typeof subCallId === "string" ? state.pendingCodeCmds?.[rootCallId] : void 0;
					const cmdIndex = bufferedCmds?.findIndex((r) => r.call === subCallId) ?? -1;
					const argsRaw = opBearingTool(name) ? argsRawOf(data?.arguments) : void 0;
					const ops = opsOfCall({
						seq: event.seq,
						time: event.time,
						tool: name,
						argsRaw,
						err: data?.isError === true
					});
					if (ops.length > 0 || bufferedCmds !== void 0 && cmdIndex >= 0) {
						const s = ensure([]);
						if (ops.length > 0) bufferCodeOps(s, rootCallId, ops);
						if (bufferedCmds !== void 0 && cmdIndex >= 0) {
							const prev = bufferedCmds[cmdIndex];
							const texts = resultTextsOf(data?.content);
							const markers = markersOfText(texts.at(-1) ?? "");
							const isError = data?.isError === true;
							const next = {
								...prev,
								...resultPatchOf(texts, markers),
								err: isError
							};
							if (markers.backgroundAck === true) {
								next.background = true;
								if (prev.background !== true) bumpBg(s);
							} else {
								const outcome = outcomeOfMarkers(markers, isError);
								next.status = outcome.status;
								if (outcome.exit !== void 0) next.exit = outcome.exit;
								if (outcome.exitInferred === true) next.exitInferred = true;
								next.end = event.time;
								next.derived = true;
							}
							const list = [...bufferedCmds];
							list[cmdIndex] = next;
							s.pendingCodeCmds = {
								...state.pendingCodeCmds,
								[rootCallId]: list
							};
						}
					}
				}
				break;
			}
			case "assistant/attempt": {
				const start = state.stepStart;
				if (start === void 0 || start.firstToken !== void 0) return state;
				const first = firstTokenTimeOfStream(data?.stream);
				if (first === void 0) return state;
				const s = ensure([]);
				s.stepStart = {
					time: start.time,
					firstToken: first
				};
				break;
			}
			case "step/start": {
				const s = ensure([]);
				s.stepStart = { time: event.time };
				delete s.stepSpans;
				delete s.stepWaits;
				delete s.stepApprovals;
				delete s.stepRequestSeq;
				delete s.stepBeats;
				delete s.stepBeatsFull;
				break;
			}
			case "step/end": {
				const start = state.stepStart;
				if (start === void 0) return state;
				const s = ensure(state.stepRequestSeq !== void 0 ? ["timing", "requests"] : ["timing"]);
				const timing = ensureTiming(s);
				timing.wallMs += durOf(start.time, event.time);
				const waits = [...state.stepWaits ?? []];
				for (const id in state.stepApprovals) waits.push({
					start: state.stepApprovals[id],
					end: event.time
				});
				waits.sort((a, b) => a.start - b.start || a.end - b.end);
				let waitMs = 0;
				let waitCursor = start.time;
				for (const wait of waits) {
					const from = Math.max(waitCursor, wait.start);
					const to = Math.min(wait.end, event.time);
					if (to > from) {
						waitMs += to - from;
						waitCursor = to;
					}
				}
				const activeMs = durOf(start.time, event.time) - waitMs;
				const last = state.requests.at(-1);
				const responseTime = last !== void 0 && last.seq === state.stepRequestSeq ? last.time : void 0;
				if (responseTime !== void 0 && last !== void 0) s.requests[s.requests.length - 1] = {
					...last,
					activeMs
				};
				const painted = [];
				for (const span of state.stepSpans ?? []) {
					const from = Math.max(start.time, span.start);
					const to = Math.min(event.time, span.end);
					if (to > from) painted.push({
						kind: span.kind,
						start: from,
						end: to
					});
				}
				painted.sort((a, b) => a.start - b.start || a.end - b.end);
				const zoneStart = responseTime ?? start.time;
				const gapIdle = state.stepBeatsFull === true ? [] : idleGapWindows(state.stepBeats ?? [], start.time, event.time, zoneStart);
				const waitIdle = mergeWindows(waits.map((w) => ({
					start: Math.max(w.start, zoneStart),
					end: Math.min(w.end, event.time)
				})));
				const residueIdle = mergeWindows([...gapIdle, ...waitIdle]);
				const flushed = [];
				let cursor = start.time;
				let idleMs = 0;
				for (const span of painted) {
					const from = Math.max(cursor, span.start);
					if (span.end <= from) continue;
					idleMs += carveWindows(flushed, "other", cursor, from, residueIdle);
					idleMs += carveWindows(flushed, span.kind, from, span.end, waitIdle);
					cursor = span.end;
				}
				idleMs += carveWindows(flushed, "other", cursor, event.time, residueIdle);
				if (bounds.headOnly !== true) s.spans = [...state.spans, ...flushed];
				let toolBusyMs = 0;
				for (const span of flushed) if (span.kind === "tools") toolBusyMs += span.end - span.start;
				if (timing.toolBusyMs !== void 0) timing.toolBusyMs += toolBusyMs;
				if (idleMs > 0) timing.idleMs = (timing.idleMs ?? 0) + idleMs;
				delete s.stepStart;
				delete s.stepSpans;
				delete s.stepWaits;
				delete s.stepApprovals;
				delete s.stepRequestSeq;
				delete s.stepBeats;
				delete s.stepBeatsFull;
				bumpDetailRev(s);
				break;
			}
			case "approval/asked": {
				const id = data?.id;
				if (state.stepStart === void 0 || typeof id !== "string") return state;
				const s = ensure([]);
				s.stepApprovals = {
					...state.stepApprovals,
					[id]: event.time
				};
				break;
			}
			case "approval/decided": {
				const id = data?.id;
				const open = state.stepApprovals;
				const askedAt = typeof id === "string" ? open?.[id] : void 0;
				if (open === void 0 || askedAt === void 0) return state;
				const s = ensure([]);
				s.stepWaits = [...state.stepWaits ?? [], {
					start: askedAt,
					end: event.time
				}];
				const kept = {};
				for (const k in open) if (k !== id) kept[k] = open[k];
				if (Object.keys(kept).length > 0) s.stepApprovals = kept;
				else delete s.stepApprovals;
				break;
			}
			case "user/message":
			case "developer/message": {
				const developer = event.type === "developer/message";
				const msg = developer ? messageOf$2(data) : deriveEventMessage(event);
				if (developer && (msg === null || !Array.isArray(msg.content))) return state;
				const s = ensure([
					"surface",
					"sums",
					"archived",
					"events"
				]);
				bumpDetailRev(s);
				const node = applySurface(s, event, event.type, msg, bounds);
				const source = msg?.source;
				if (developer || isInjection(source)) {
					const rec = {
						seq: event.seq,
						time: event.time,
						kind: "inject",
						form: typeof source?.form === "string" && source.form !== "" ? source.form : "context",
						tokens: node.tokens
					};
					if (source?.kind === "skill-invocation") {
						rec.sub = "skill";
						rec.name = typeof source.name === "string" ? source.name : "?";
					} else {
						const label = injectionSourceName(source);
						if (label !== "") {
							rec.name = label;
							node.name = label;
						}
						if (source?.form === "notice" && typeof source.summary === "string" && source.summary !== "") rec.detail = source.summary;
					}
					s.events.push(rec);
				} else {
					s.humanInputs = (s.humanInputs ?? 0) + 1;
					if (node.text !== void 0 && node.text !== "") s.lastUser = node.text;
				}
				break;
			}
			case "tool/result": {
				const toolMsg = deriveEventMessage(event);
				const srcId = (toolMsg?.source)?.callId;
				const pendingEntry = typeof srcId === "string" && Object.hasOwn(state.callNames, srcId) ? state.callNames[srcId] : void 0;
				const buffered = typeof srcId === "string" ? state.pendingCodeOps?.[srcId] : void 0;
				const bufferedCmds = typeof srcId === "string" ? state.pendingCodeCmds?.[srcId] : void 0;
				const commandCall = pendingEntry !== void 0 && commandTool(pendingEntry.name) !== null;
				const s = ensure([
					"surface",
					"sums",
					"archived",
					"events",
					"fileOps",
					"timing",
					...(bufferedCmds?.length ?? 0) > 0 || commandCall ? ["commands"] : []
				]);
				bumpDetailRev(s);
				const node = applySurface(s, event, event.type, toolMsg, bounds);
				if (node.tool === ASK_USER_TOOL) s.humanInputs = (s.humanInputs ?? 0) + 1;
				if (pendingEntry !== void 0 && pendingEntry.name === ASK_USER_TOOL && state.stepStart !== void 0) s.stepWaits = [...state.stepWaits ?? [], {
					start: pendingEntry.start,
					end: event.time
				}];
				if (pendingEntry !== void 0) {
					pushFileOps(s, opsOfCall({
						seq: event.seq,
						time: event.time,
						tool: pendingEntry.name,
						argsRaw: pendingEntry.argsRaw,
						meta: data?.meta,
						err: toolMsg?.isError === true
					}), bounds);
					if (typeof srcId === "string" && commandTool(pendingEntry.name) !== null) {
						const index = findCommandIndex(s.commands, srcId);
						if (index >= 0) {
							const prev = s.commands[index];
							const texts = resultTextsOf(toolMsg?.content);
							const markers = markersOfText(texts.at(-1) ?? "");
							const isError = toolMsg?.isError === true;
							const next = {
								...prev,
								...resultPatchOf(texts, markers),
								resultSeq: event.seq,
								err: isError
							};
							if (markers.exit !== void 0) delete next.exitInferred;
							const metaCwd = (data?.meta)?.cwd;
							if (typeof metaCwd === "string" && metaCwd !== "") next.cwd = metaCwd;
							if (markers.backgroundAck === true) {
								next.background = true;
								if (prev.background !== true) bumpBg(s);
							} else if (prev.status === "running") {
								const outcome = outcomeOfMarkers(markers, isError);
								next.status = outcome.status;
								if (prev.tool !== "run_code") {
									if (outcome.exit !== void 0) next.exit = outcome.exit;
									if (outcome.exitInferred === true) next.exitInferred = true;
								}
								next.end = event.time;
								next.derived = true;
							}
							setCommand(s, index, next);
						}
					}
				}
				if (buffered !== void 0 && buffered.length > 0) {
					const program = parseCallArgs(pendingEntry?.argsRaw)?.description;
					pushFileOps(s, buffered.map((op) => ({
						...op,
						parent: event.seq,
						...typeof program === "string" && program !== "" ? { program } : {}
					})), bounds);
					const kept = {};
					for (const k in s.pendingCodeOps) if (k !== srcId) kept[k] = s.pendingCodeOps[k];
					if (Object.keys(kept).length > 0) s.pendingCodeOps = kept;
					else delete s.pendingCodeOps;
				}
				if (bufferedCmds !== void 0 && bufferedCmds.length > 0) {
					for (const rec of bufferedCmds) {
						const next = {
							...rec,
							parent: event.seq
						};
						s.commands.push(next);
						if (next.status !== "running") tallyRun(s, next);
					}
					const kept = {};
					for (const k in s.pendingCodeCmds) if (k !== srcId) kept[k] = s.pendingCodeCmds[k];
					if (Object.keys(kept).length > 0) s.pendingCodeCmds = kept;
					else delete s.pendingCodeCmds;
				}
				if (node.tool === "skill" || node.tool === void 0) {
					const name = skillNameOf(toolMsg);
					if (name !== "") {
						node.skill = name;
						if (node.tool === void 0) node.tool = "skill";
						s.sums.tool -= node.tokens;
						node.cat = "skill";
						s.sums.skill += node.tokens;
						s.events.push({
							seq: event.seq,
							time: event.time,
							kind: "inject",
							form: "instructions",
							sub: "skill",
							name,
							tokens: node.tokens
						});
						if (bounds.headOnly === true) {
							const i = s.surface.findIndex((n) => n.seq === node.seq);
							/* v8 ignore next 1 */
							if (i >= 0) s.surface[i] = surfaceNodeOf(node, bounds);
						}
					}
				}
				break;
			}
			case "assistant/message": {
				const usage = data?.usage;
				const s = ensure([
					"surface",
					"sums",
					"archived",
					"events",
					"requests",
					"timing"
				]);
				bumpDetailRev(s);
				const total = s.systemTokens + s.toolsTokens + s.sums.user + s.sums.inject + s.sums.skill + s.sums.assistant + s.sums.tool;
				const slim = {
					time: event.time,
					seq: event.seq,
					total
				};
				const full = bounds.headOnly === true ? null : {
					...slim,
					system: s.systemTokens,
					tools: s.toolsTokens,
					user: s.sums.user,
					inject: s.sums.inject,
					skill: s.sums.skill,
					assistant: s.sums.assistant,
					tool: s.sums.tool
				};
				const record = full ?? slim;
				if (data && typeof data.turn === "number") record.turn = data.turn;
				if (data && typeof data.step === "number") record.step = data.step;
				if (state.stepStart !== void 0) s.stepRequestSeq = record.seq;
				let output = null;
				if (usage !== null && typeof usage === "object") {
					const input = tokenCountOf(usage.inputTokens);
					const cacheRead = tokenCountOf(usage.cacheReadTokens);
					const cacheWrite = tokenCountOf(usage.cacheWriteTokens);
					output = tokenCountOf(usage.outputTokens);
					if (input !== null || cacheRead !== null || cacheWrite !== null || output !== null) {
						record.prompt = (input ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0);
						if (full !== null) {
							if (cacheRead !== null) full.cacheRead = cacheRead;
							if (output !== null) full.output = output;
						}
						accumulateCost(s, event.time, {
							uncached: input ?? 0,
							cacheRead: cacheRead ?? 0,
							cacheWrite: cacheWrite ?? 0,
							output: output ?? 0
						});
					}
				}
				s.requests.push(record);
				const prevLast = state.requests.at(-1);
				s.turnRuns = (state.turnRuns ?? countTurnRuns(state.requests)) + (prevLast === void 0 ? record.turn !== void 0 ? 1 : 0 : record.turn === prevLast.turn ? 0 : 1);
				const timing = ensureTiming(s);
				timing.calls += 1;
				const stepStart = state.stepStart;
				if (stepStart !== void 0) {
					const streamTiming = streamTimingOf(data?.stream, event.time);
					const firstToken = stepStart.firstToken ?? streamTiming.firstToken;
					if (firstToken !== void 0) {
						const decodeBlocks = streamTiming.spans;
						let decodeStart = firstToken;
						for (const block of decodeBlocks) decodeStart = Math.min(decodeStart, block.start);
						timing.ttftMs += durOf(stepStart.time, decodeStart);
						timing.genMs += durOf(decodeStart, event.time);
						const modelSpans = [{
							kind: "ttft",
							start: stepStart.time,
							end: decodeStart
						}];
						for (const block of decodeBlocks) {
							const to = Math.min(event.time, block.end);
							if (to <= block.start) continue;
							modelSpans.push({
								kind: block.kind,
								start: modelSpans.length === 1 ? decodeStart : block.start,
								end: to
							});
						}
						s.stepSpans = [...s.stepSpans ?? [], ...modelSpans];
						if (output !== null) {
							timing.speedMs = (timing.speedMs ?? 0) + durOf(firstToken, event.time);
							timing.speedTokens = (timing.speedTokens ?? 0) + output;
						}
						const tally = streamTiming.tally;
						for (const kind of DECODE_KINDS) addDecode(timing, kind, tally.spans[kind], tally.blocks[kind]);
					}
				}
				const asstMsg = deriveEventMessage(event);
				const asstNode = applySurface(s, event, event.type, asstMsg, bounds);
				if (asstNode.text !== void 0) s.answers = (s.answers ?? 0) + 1;
				const providerReasoning = usage !== null && typeof usage === "object" ? tokenCountOf(usage.reasoningTokens) : null;
				const generated = providerReasoning === null ? asstNode.reasoning ?? 0 : output === null ? providerReasoning : Math.min(providerReasoning, output);
				if (generated > 0) s.generatedReasoning = (s.generatedReasoning ?? 0) + generated;
				const generatedAnswers = asstNode.answerTokens ?? 0;
				if (generatedAnswers > 0) s.generatedAnswerTokens = (s.generatedAnswerTokens ?? 0) + generatedAnswers;
				const generatedCalls = asstNode.callTokens ?? 0;
				if (generatedCalls > 0) s.generatedCallTokens = (s.generatedCallTokens ?? 0) + generatedCalls;
				break;
			}
			case "session/end-seed": {
				if (data?.inherited !== true) break;
				const s = ensure([]);
				s.cost = {};
				delete s.generatedReasoning;
				delete s.generatedAnswerTokens;
				delete s.generatedCallTokens;
				break;
			}
			case "plan/mode":
				if (data && typeof data.active === "boolean") {
					const s = ensure(["events"]);
					s.events.push({
						seq: event.seq,
						time: event.time,
						kind: "mode",
						name: data.active ? "plan.on" : "plan.off"
					});
					bumpDetailRev(s);
				}
				break;
			case "compaction/summary":
			case "compaction/prune": {
				const s = ensure(["events"]);
				bumpDetailRev(s);
				if (data && Array.isArray(data.shadowedSeqs)) {
					s.pendingShadowedSeqs = data.shadowedSeqs.filter((x) => typeof x === "number");
					s.pendingShadowEventSeq = event.seq;
				}
				s.events.push({
					seq: event.seq,
					time: event.time,
					kind: event.type === "compaction/summary" ? "compaction" : "prune",
					tokens: data && typeof data.shadowedTokenCount === "number" ? data.shadowedTokenCount : 0,
					...event.type === "compaction/summary" && data && Array.isArray(data.shadowedSeqs) ? { count: data.shadowedSeqs.length } : {}
				});
				break;
			}
			default: return state;
		}
	} catch {
		st = void 0;
	}
	if (st !== void 0) {
		trimState(st, bounds);
		return st;
	}
	return state;
}
//#endregion
//#region src/integrations/metasteer-context/host/config.ts
const DEFAULT_BOUNDS = {
	maxRequestSteps: 1500,
	maxKeptTurns: 300,
	maxEvents: 400,
	maxNodes: 2e3,
	maxArchiveNodes: 400,
	maxFileOps: 400,
	maxCommands: 400,
	maxCommandChars: 4096
};
function volatileField(field) {
	const volatile = field.volatile;
	return typeof volatile === "function" ? volatile.call(field) : field;
}
function count(defaultValue) {
	return z.number().min(1).step(1).default(defaultValue);
}
const Config = z.object({
	maxRequestSteps: count(DEFAULT_BOUNDS.maxRequestSteps),
	maxKeptTurns: count(DEFAULT_BOUNDS.maxKeptTurns),
	maxEvents: count(DEFAULT_BOUNDS.maxEvents),
	maxNodes: count(DEFAULT_BOUNDS.maxNodes),
	maxArchiveNodes: count(DEFAULT_BOUNDS.maxArchiveNodes),
	maxFileOps: count(DEFAULT_BOUNDS.maxFileOps),
	maxCommands: count(DEFAULT_BOUNDS.maxCommands),
	maxCommandChars: count(DEFAULT_BOUNDS.maxCommandChars),
	defaultPlacement: volatileField(z.union([
		"all",
		"tab",
		"sidebar",
		"hide"
	]).default("all").loose()),
	defaultGranularity: volatileField(z.union(["step", "turn"]).default("step").loose()),
	defaultTrendMode: volatileField(z.union(["total", "delta"]).default("total").loose()),
	defaultDeltaBase: volatileField(z.union(["step", "turn"]).default("step").loose()),
	defaultToolSort: volatileField(z.union([
		"size",
		"count",
		"name"
	]).default("count").loose()),
	defaultFileSort: volatileField(z.union([
		"count",
		"lines",
		"latest",
		"path",
		"name"
	]).default("lines").loose()),
	insightsEntry: volatileField(z.union(["show", "hide"]).default("show").loose()),
	defaultDurationCurve: volatileField(z.union(["show", "hide"]).default("show").loose()),
	overviewAutoSteps: volatileField(z.union([
		"100",
		"200",
		"300",
		"off"
	]).default("100").loose()),
	defaultOverviewRange: volatileField(z.union([
		"today",
		"7d",
		"30d",
		"all"
	]).default("30d").loose()),
	fleetTab: volatileField(z.union(["show", "hide"]).default("show").loose()),
	promptPrefix: volatileField(z.string().default("").loose()),
	promptSuffix: volatileField(z.string().default("").loose())
});
function resolveBounds(config) {
	const resolved = Config(config ?? {});
	return {
		maxRequestSteps: resolved.maxRequestSteps,
		maxKeptTurns: resolved.maxKeptTurns,
		maxEvents: resolved.maxEvents,
		maxNodes: resolved.maxNodes,
		maxArchiveNodes: resolved.maxArchiveNodes,
		maxFileOps: resolved.maxFileOps,
		maxCommands: resolved.maxCommands,
		maxCommandChars: resolved.maxCommandChars
	};
}
//#endregion
//#region src/integrations/metasteer-context/host/timeline.ts
const surfaceNodeSchema = z$1.object({
	seq: z$1.number().int().nonnegative(),
	time: z$1.number().optional(),
	cat: z$1.enum([
		"user",
		"inject",
		"skill",
		"assistant",
		"tool"
	]),
	tokens: z$1.number().int().nonnegative(),
	reasoning: z$1.number().int().nonnegative().optional(),
	answerTokens: z$1.number().int().nonnegative().optional(),
	callTokens: z$1.number().int().nonnegative().optional(),
	imgs: z$1.number().int().nonnegative().optional(),
	gone: z$1.number().int().nonnegative().optional(),
	form: z$1.string().optional(),
	name: z$1.string().optional(),
	text: z$1.string().optional(),
	tool: z$1.string().optional(),
	err: z$1.boolean().optional(),
	skill: z$1.string().optional(),
	calls: z$1.array(z$1.string()).optional()
}).strict();
const systemPromptNodeSchema = z$1.object({
	seq: z$1.number().int().nonnegative(),
	time: z$1.number(),
	tokens: z$1.number().int().nonnegative()
}).strict();
const requestRecordSchema = z$1.object({
	turn: z$1.number().optional(),
	step: z$1.number().optional(),
	time: z$1.number(),
	seq: z$1.number(),
	system: z$1.number().int().nonnegative().optional(),
	tools: z$1.number().int().nonnegative().optional(),
	user: z$1.number().int().nonnegative().optional(),
	inject: z$1.number().int().nonnegative().optional(),
	assistant: z$1.number().int().nonnegative().optional(),
	tool: z$1.number().int().nonnegative().optional(),
	total: z$1.number().int().nonnegative(),
	prompt: z$1.number().int().nonnegative().optional(),
	skill: z$1.number().int().nonnegative().optional(),
	cacheRead: z$1.number().int().nonnegative().optional(),
	output: z$1.number().int().nonnegative().optional(),
	activeMs: z$1.number().nonnegative().optional(),
	stepCount: z$1.number().int().positive().optional()
}).strict();
const contextEventSchema = z$1.object({
	seq: z$1.number(),
	time: z$1.number(),
	kind: z$1.enum([
		"compaction",
		"prune",
		"inject",
		"model",
		"mode"
	]),
	form: z$1.string().optional(),
	tokens: z$1.number().optional(),
	count: z$1.number().optional(),
	sub: z$1.string().optional(),
	name: z$1.string().optional(),
	detail: z$1.string().optional(),
	from: z$1.string().optional(),
	to: z$1.string().optional(),
	fromTurn: z$1.number().optional(),
	fromStep: z$1.number().optional(),
	turn: z$1.number().optional(),
	step: z$1.number().optional()
}).strict();
const fileOpSchema = z$1.object({
	seq: z$1.number().int().nonnegative(),
	path: z$1.string(),
	kind: z$1.enum([
		"read",
		"write",
		"search"
	]),
	tool: z$1.string(),
	time: z$1.number().optional(),
	err: z$1.boolean(),
	added: z$1.number().int().nonnegative(),
	removed: z$1.number().int().nonnegative(),
	detail: z$1.string().optional(),
	hits: z$1.number().int().positive().optional(),
	read: z$1.union([z$1.object({
		start: z$1.number().int().positive(),
		count: z$1.number().int().nonnegative()
	}).strict(), z$1.object({
		count: z$1.number().int().positive(),
		est: z$1.literal(true)
	}).strict()]).optional(),
	parent: z$1.number().int().nonnegative().optional(),
	program: z$1.string().optional(),
	pattern: z$1.literal(true).optional(),
	gone: z$1.number().int().nonnegative().optional()
}).strict();
const commandSchema = z$1.object({
	seq: z$1.number().int().nonnegative(),
	resultSeq: z$1.number().int().nonnegative().optional(),
	time: z$1.number(),
	tool: z$1.string(),
	cmd: z$1.string().optional(),
	cmdTruncated: z$1.literal(true).optional(),
	description: z$1.string().optional(),
	cwd: z$1.string().optional(),
	timeoutMs: z$1.number().positive().optional(),
	background: z$1.literal(true).optional(),
	sandbox: z$1.string().optional(),
	codeMode: z$1.literal(true).optional(),
	parent: z$1.number().int().nonnegative().optional(),
	turn: z$1.number().optional(),
	step: z$1.number().optional(),
	start: z$1.number(),
	end: z$1.number().optional(),
	status: z$1.enum([
		"running",
		"completed",
		"failed",
		"killed"
	]),
	exit: z$1.number().int().optional(),
	exitInferred: z$1.literal(true).optional(),
	signal: z$1.string().optional(),
	timedOut: z$1.literal(true).optional(),
	stopped: z$1.literal(true).optional(),
	denied: z$1.literal(true).optional(),
	err: z$1.boolean(),
	outChars: z$1.number().int().nonnegative().optional(),
	outTruncated: z$1.literal(true).optional(),
	stderr: z$1.literal(true).optional(),
	derived: z$1.literal(true).optional(),
	gone: z$1.number().int().nonnegative().optional()
}).strict();
const commandStateSchema = commandSchema.extend({ call: z$1.string().optional() }).strict();
const commandStatsSchema = z$1.object({
	runs: z$1.number().int().nonnegative(),
	failed: z$1.number().int().nonnegative(),
	ms: z$1.number().nonnegative(),
	bg: z$1.number().int().nonnegative()
}).strict();
const timingSpanSchema = z$1.object({
	kind: z$1.enum([
		"ttft",
		"reasoning",
		"text",
		"toolarg",
		"tools",
		"other"
	]),
	start: z$1.number(),
	end: z$1.number()
}).strict();
const currentSchema = z$1.object({
	system: z$1.number().int().nonnegative(),
	tools: z$1.number().int().nonnegative(),
	user: z$1.number().int().nonnegative(),
	inject: z$1.number().int().nonnegative(),
	skill: z$1.number().int().nonnegative(),
	assistant: z$1.number().int().nonnegative(),
	assistantReasoning: z$1.number().int().nonnegative().optional(),
	assistantAnswerTokens: z$1.number().int().nonnegative().optional(),
	assistantCallTokens: z$1.number().int().nonnegative().optional(),
	tool: z$1.number().int().nonnegative(),
	total: z$1.number().int().nonnegative()
}).strict();
const costBucketsSchema = z$1.object({
	uncached: z$1.number().int().nonnegative(),
	cacheRead: z$1.number().int().nonnegative(),
	cacheWrite: z$1.number().int().nonnegative(),
	output: z$1.number().int().nonnegative()
}).strict();
const costModelSchema = z$1.object({
	peak: costBucketsSchema.optional(),
	off: costBucketsSchema.optional()
}).strict();
const costModelsSchema = z$1.record(z$1.string(), costModelSchema);
const costUsageSchema = z$1.record(z$1.string(), costModelsSchema);
const toolTimingSchema = z$1.object({
	calls: z$1.number().int().nonnegative(),
	ms: z$1.number().nonnegative()
}).strict();
const timingTotalsSchema = z$1.object({
	wallMs: z$1.number().nonnegative(),
	ttftMs: z$1.number().nonnegative(),
	genMs: z$1.number().nonnegative(),
	reasoningMs: z$1.number().nonnegative().optional(),
	reasoningBlocks: z$1.number().int().nonnegative().optional(),
	textMs: z$1.number().nonnegative().optional(),
	textBlocks: z$1.number().int().nonnegative().optional(),
	toolArgMs: z$1.number().nonnegative().optional(),
	toolArgBlocks: z$1.number().int().nonnegative().optional(),
	speedTokens: z$1.number().nonnegative().optional(),
	speedMs: z$1.number().nonnegative().optional(),
	calls: z$1.number().int().nonnegative(),
	toolsMs: z$1.number().nonnegative(),
	toolBusyMs: z$1.number().nonnegative().optional(),
	idleMs: z$1.number().nonnegative().optional(),
	toolCalls: z$1.number().int().nonnegative(),
	tools: z$1.record(z$1.string(), toolTimingSchema)
}).strict();
const unsupportedSchema = z$1.object({
	current: z$1.string(),
	minimum: z$1.string()
}).strict();
const countsSchema = z$1.object({
	turns: z$1.number().int().nonnegative(),
	steps: z$1.number().int().nonnegative(),
	injects: z$1.number().int().nonnegative(),
	compactions: z$1.number().int().nonnegative(),
	prunes: z$1.number().int().nonnegative(),
	skills: z$1.number().int().nonnegative().optional()
}).strict();
const lastSchema = z$1.object({
	seq: z$1.number(),
	total: z$1.number().int().nonnegative(),
	prompt: z$1.number().int().nonnegative().optional()
}).strict();
const contextTimelineSchema = z$1.object({
	ok: z$1.literal(true),
	unsupported: unsupportedSchema.optional(),
	model: z$1.string().optional(),
	provider: z$1.string().optional(),
	reasoningEffort: z$1.string().optional(),
	contextWindow: z$1.number().optional(),
	maxOutputTokens: z$1.number().positive().optional(),
	current: currentSchema,
	images: z$1.number().int().nonnegative().optional(),
	generatedReasoning: z$1.number().int().nonnegative().optional(),
	generatedAnswerTokens: z$1.number().int().nonnegative().optional(),
	generatedCallTokens: z$1.number().int().nonnegative().optional(),
	toolCalls: z$1.number().int().nonnegative().optional(),
	humanInputs: z$1.number().int().nonnegative().optional(),
	answers: z$1.number().int().nonnegative().optional(),
	lastUser: z$1.string().optional(),
	counts: countsSchema.optional(),
	last: lastSchema.optional(),
	detailRev: z$1.number().int().nonnegative().optional(),
	requests: z$1.array(requestRecordSchema).optional(),
	events: z$1.array(contextEventSchema).optional(),
	cost: costUsageSchema.optional(),
	timing: timingTotalsSchema.optional(),
	systems: z$1.array(systemPromptNodeSchema).optional(),
	nodes: z$1.array(surfaceNodeSchema).optional(),
	droppedNodes: z$1.number().int().nonnegative().optional(),
	archive: z$1.array(surfaceNodeSchema).optional(),
	surfaceFloor: z$1.number().int().nonnegative().optional(),
	archiveFloor: z$1.number().int().nonnegative().optional(),
	fileOps: z$1.array(fileOpSchema).optional(),
	fileOpsFloor: z$1.number().int().nonnegative().optional(),
	commands: z$1.array(commandSchema).optional(),
	commandsFloor: z$1.number().int().nonnegative().optional(),
	commandStats: commandStatsSchema.optional(),
	spans: z$1.array(timingSpanSchema).optional()
}).strict();
const timelineStateSchema = z$1.object({
	surface: z$1.array(surfaceNodeSchema),
	assistantReasoning: z$1.number().int().nonnegative(),
	assistantAnswerTokens: z$1.number().int().nonnegative(),
	assistantCallTokens: z$1.number().int().nonnegative(),
	sums: z$1.object({
		user: z$1.number().int().nonnegative(),
		inject: z$1.number().int().nonnegative(),
		skill: z$1.number().int().nonnegative(),
		assistant: z$1.number().int().nonnegative(),
		tool: z$1.number().int().nonnegative()
	}).strict(),
	systemTokens: z$1.number().int().nonnegative(),
	systems: z$1.array(systemPromptNodeSchema).optional(),
	toolsTokens: z$1.number().int().nonnegative(),
	model: z$1.string().optional(),
	provider: z$1.string().optional(),
	reasoningEffort: z$1.string().optional(),
	lastModel: z$1.string().optional(),
	contextWindow: z$1.number().optional(),
	maxOutputTokens: z$1.number().positive().optional(),
	requests: z$1.array(requestRecordSchema),
	turnRuns: z$1.number().int().nonnegative().optional(),
	events: z$1.array(contextEventSchema),
	archived: z$1.array(surfaceNodeSchema),
	cost: costUsageSchema.optional(),
	generatedReasoning: z$1.number().int().nonnegative().optional(),
	generatedAnswerTokens: z$1.number().int().nonnegative().optional(),
	generatedCallTokens: z$1.number().int().nonnegative().optional(),
	archiveFloor: z$1.number().optional(),
	timing: timingTotalsSchema.optional(),
	humanInputs: z$1.number().int().nonnegative().optional(),
	answers: z$1.number().int().nonnegative().optional(),
	lastUser: z$1.string().optional(),
	stepStart: z$1.object({
		time: z$1.number(),
		firstToken: z$1.number().optional()
	}).strict().optional(),
	stepWaits: z$1.array(z$1.object({
		start: z$1.number(),
		end: z$1.number()
	}).strict()).optional(),
	stepApprovals: z$1.record(z$1.string(), z$1.number()).optional(),
	stepRequestSeq: z$1.number().optional(),
	stepBeats: z$1.array(z$1.number()).optional(),
	stepBeatsFull: z$1.boolean().optional(),
	callNames: z$1.record(z$1.string(), z$1.object({
		name: z$1.string(),
		start: z$1.number(),
		argsRaw: z$1.string().optional()
	}).strict()),
	pendingShadowedSeqs: z$1.array(z$1.number()).optional(),
	pendingShadowEventSeq: z$1.number().optional(),
	detailRev: z$1.number().int().nonnegative().optional(),
	fileOps: z$1.array(fileOpSchema),
	fileOpsFloor: z$1.number().int().nonnegative().optional(),
	commands: z$1.array(commandStateSchema),
	commandsFloor: z$1.number().int().nonnegative().optional(),
	commandStats: commandStatsSchema.optional(),
	pendingCodeCmds: z$1.record(z$1.string(), z$1.array(commandStateSchema)).optional(),
	spans: z$1.array(timingSpanSchema),
	stepSpans: z$1.array(timingSpanSchema).optional(),
	pendingCodeOps: z$1.record(z$1.string(), z$1.array(fileOpSchema)).optional()
});
function createContextTimelineDefinition(config, slim) {
	const bounds = resolveBounds(config);
	const headBounds = {
		...bounds,
		headOnly: true
	};
	const view = (state) => slim() ? buildTimelineHead(state) : buildTimelineView(state, bounds);
	return {
		key: "metasteerContextTimeline",
		stateSchema: timelineStateSchema,
		wire: {
			viewSchema: contextTimelineSchema,
			view
		},
		init: () => createTimelineState(),
		apply: (state, event) => applyTimeline(state, event, headBounds),
		stateVersion: 37
	};
}
//#endregion
//#region src/integrations/metasteer-context/shared/days.ts
function dayKeyOf(time) {
	if (!Number.isFinite(time)) return null;
	const d = new Date(time);
	const y = d.getFullYear();
	if (!Number.isFinite(y) || y < 1970 || y > 9999) return null;
	return `${String(y).padStart(4, "0")}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
//#endregion
//#region src/integrations/metasteer-context/host/activity.ts
const MAX_KEPT_DAYS = 400;
const MAX_SKILLS_PER_DAY = 100;
const MAX_TOOLS_PER_DAY = 64;
const MAX_PROGRAMS_PER_DAY = 64;
const MAX_PENDING_TOOL_CALLS = 100;
const activityTallySchema = z$1.object({
	n: z$1.number().int().nonnegative(),
	last: z$1.number()
}).strict();
const toolStartSchema = z$1.object({
	start: z$1.number().nonnegative(),
	day: z$1.string(),
	name: z$1.string().optional()
}).strict();
const activityDaySchema = z$1.object({
	tokens: z$1.number().int().nonnegative(),
	requests: z$1.number().int().nonnegative(),
	cost: costUsageSchema.optional(),
	turns: z$1.number().int().nonnegative().optional(),
	toolCalls: z$1.number().int().nonnegative().optional(),
	toolsMs: z$1.number().nonnegative().optional(),
	wallMs: z$1.number().nonnegative().optional(),
	skills: z$1.record(z$1.string(), activityTallySchema).optional(),
	tools: z$1.record(z$1.string(), activityTallySchema).optional(),
	cmds: z$1.record(z$1.string(), activityTallySchema).optional()
}).strict();
const contextActivitySchema = z$1.object({ days: z$1.record(z$1.string(), activityDaySchema) }).strict();
const activityStateSchema = z$1.object({
	days: z$1.record(z$1.string(), activityDaySchema),
	model: z$1.string().optional(),
	provider: z$1.string().optional(),
	stepStart: z$1.number().optional(),
	lastTurn: z$1.number().optional(),
	toolStarts: z$1.record(z$1.string(), toolStartSchema).optional(),
	skillCalls: z$1.array(z$1.string()).optional()
});
function billedBucketsOf(value) {
	if (value === null || typeof value !== "object") return null;
	const usage = value;
	const input = tokenCountOf(usage.inputTokens);
	const cacheRead = tokenCountOf(usage.cacheReadTokens);
	const cacheWrite = tokenCountOf(usage.cacheWriteTokens);
	const output = tokenCountOf(usage.outputTokens);
	if (input === null && cacheRead === null && cacheWrite === null && output === null) return null;
	return {
		uncached: input ?? 0,
		cacheRead: cacheRead ?? 0,
		cacheWrite: cacheWrite ?? 0,
		output: output ?? 0
	};
}
function withDayEntry(state, key, entry) {
	let days = {
		...state.days,
		[key]: entry
	};
	const keys = Object.keys(days);
	if (keys.length > MAX_KEPT_DAYS) {
		keys.sort();
		const drop = new Set(keys.slice(0, keys.length - MAX_KEPT_DAYS));
		days = Object.fromEntries(Object.entries(days).filter(([k]) => !drop.has(k)));
	}
	return {
		...state,
		days
	};
}
function copyDay(prev) {
	return {
		tokens: prev?.tokens ?? 0,
		requests: prev?.requests ?? 0,
		...prev?.cost !== void 0 ? { cost: prev.cost } : {},
		...prev?.turns !== void 0 ? { turns: prev.turns } : {},
		...prev?.toolCalls !== void 0 ? { toolCalls: prev.toolCalls } : {},
		...prev?.toolsMs !== void 0 ? { toolsMs: prev.toolsMs } : {},
		...prev?.wallMs !== void 0 ? { wallMs: prev.wallMs } : {},
		...prev?.skills !== void 0 ? { skills: prev.skills } : {},
		...prev?.tools !== void 0 ? { tools: prev.tools } : {},
		...prev?.cmds !== void 0 ? { cmds: prev.cmds } : {}
	};
}
function withDayPatch(state, key, patch) {
	return withDayEntry(state, key, {
		...copyDay(state.days[key]),
		...patch
	});
}
function bumpTally(table, name, time, cap) {
	const prev = table?.[name];
	if (prev !== void 0) return {
		...table,
		[name]: {
			n: prev.n + 1,
			last: Math.max(prev.last, time)
		}
	};
	if (table !== void 0 && Object.keys(table).length >= cap) return null;
	return {
		...table ?? {},
		[name]: {
			n: 1,
			last: time
		}
	};
}
function withTally(state, key, field, name, time, cap) {
	const prev = state.days[key];
	const table = bumpTally(prev?.[field], name, time, cap);
	return table === null ? state : withDayEntry(state, key, {
		...copyDay(prev),
		[field]: table
	});
}
function withToolStart(state, callId, name, start) {
	if (!Number.isFinite(start) || start < 0) return state;
	const day = dayKeyOf(state.stepStart ?? start);
	if (day === null) return state;
	const prev = state.toolStarts?.[callId];
	if (prev !== void 0 && prev.start === start && prev.day === day && prev.name === name) return state;
	const starts = {
		...state.toolStarts,
		[callId]: {
			start,
			day,
			...name !== void 0 ? { name } : {}
		}
	};
	const entries = Object.entries(starts);
	const toolStarts = entries.length > MAX_PENDING_TOOL_CALLS ? Object.fromEntries(entries.slice(entries.length - MAX_PENDING_TOOL_CALLS)) : starts;
	return {
		...state,
		toolStarts
	};
}
function bookToolResult(state, callId, end) {
	const starts = state.toolStarts;
	const start = starts?.[callId];
	if (starts === void 0 || start === void 0) return state;
	const day = state.days[start.day];
	const timed = withDayPatch(state, start.day, {
		toolCalls: (day?.toolCalls ?? 0) + 1,
		toolsMs: (day?.toolsMs ?? 0) + durOf(start.start, end)
	});
	const kept = Object.fromEntries(Object.entries(starts).filter(([id]) => id !== callId));
	const next = { ...timed };
	if (Object.keys(kept).length > 0) next.toolStarts = kept;
	else delete next.toolStarts;
	if (start.name === void 0) return next;
	return withTally(next, start.day, "tools", start.name, Number.isFinite(end) ? end : start.start, MAX_TOOLS_PER_DAY);
}
function bookSkillLoad(state, name, time) {
	const key = dayKeyOf(time);
	return key === null ? state : withTally(state, key, "skills", name, time, MAX_SKILLS_PER_DAY);
}
function bookCommandRun(state, tool, raw, time) {
	const program = commandProgramOf(tool, raw);
	const key = dayKeyOf(state.stepStart ?? time);
	if (program === null || key === null) return state;
	return withTally(state, key, "cmds", program, time, MAX_PROGRAMS_PER_DAY);
}
function invokedSkillOf(event) {
	const data = event.data;
	const carrier = event.type === "developer/message" ? data?.message : data;
	const source = carrier !== null && typeof carrier === "object" ? carrier.source : void 0;
	if (source === null || typeof source !== "object") return "";
	const rec = source;
	return rec.kind === "skill-invocation" && typeof rec.name === "string" ? rec.name : "";
}
function toolResultCallIdOf(message) {
	if (message === null || typeof message !== "object") return null;
	const rec = message;
	if (typeof rec.toolCallId === "string" && rec.toolCallId !== "") return rec.toolCallId;
	const source = rec.source;
	if (source === null || typeof source !== "object") return null;
	const callId = source.callId;
	return typeof callId === "string" && callId !== "" ? callId : null;
}
function applyActivity(state, event) {
	if (event.type === "request/header") {
		const config = event.data?.header?.config;
		if (config === null || typeof config !== "object") return state;
		const model = typeof config.model === "string" ? config.model : void 0;
		const provider = typeof config.provider === "string" ? config.provider : void 0;
		const nextModel = model !== void 0 ? model : state.model;
		const nextProvider = provider !== void 0 ? provider : state.provider;
		if (nextModel === state.model && nextProvider === state.provider) return state;
		return {
			...state,
			...nextModel !== void 0 ? { model: nextModel } : {},
			...nextProvider !== void 0 ? { provider: nextProvider } : {}
		};
	}
	if (event.type === "step/start") {
		if (!Number.isFinite(event.time)) return state;
		return state.stepStart === event.time ? state : {
			...state,
			stepStart: event.time
		};
	}
	if (event.type === "step/end") {
		const start = state.stepStart;
		if (start === void 0) return state;
		const key = dayKeyOf(start);
		const dur = durOf(start, event.time);
		const next = { ...key === null || dur <= 0 ? state : withDayPatch(state, key, { wallMs: (state.days[key]?.wallMs ?? 0) + dur }) };
		delete next.stepStart;
		return next;
	}
	if (event.type === "session/end-seed") {
		if (event.data?.inherited !== true) return state;
		return { days: {} };
	}
	if (event.type === "user/message" || event.type === "developer/message") {
		const name = invokedSkillOf(event);
		return name === "" ? state : bookSkillLoad(state, name, event.time);
	}
	if (event.type === "tool/call") {
		const data = event.data;
		const callId = data?.callId;
		if (typeof callId !== "string" || callId === "") return state;
		const name = typeof data?.name === "string" && data.name !== "" ? data.name : void 0;
		const next = bookCommandRun(withToolStart(state, callId, name, event.time), name, data?.arguments, event.time);
		if (name !== "skill") return next;
		const pending = next.skillCalls ?? [];
		if (pending.includes(callId)) return next;
		return {
			...next,
			skillCalls: [...pending, callId].slice(-100)
		};
	}
	if (event.type === "tool/ptc-dispatch-start") {
		const data = event.data;
		return bookCommandRun(state, typeof data?.name === "string" ? data.name : void 0, data?.arguments, event.time);
	}
	if (event.type === "tool/result") {
		const message = event.data?.message;
		const callId = toolResultCallIdOf(message);
		const next = callId === null ? state : bookToolResult(state, callId, event.time);
		const pending = next.skillCalls;
		if (callId === null || pending === void 0 || !pending.includes(callId)) return next;
		const skillCalls = pending.filter((id) => id !== callId);
		const consumed = { ...next };
		if (skillCalls.length > 0) consumed.skillCalls = skillCalls;
		else delete consumed.skillCalls;
		const name = skillNameOf(message);
		return name === "" ? consumed : bookSkillLoad(consumed, name, event.time);
	}
	if (event.type !== "assistant/message") return state;
	const initiated = state.stepStart !== void 0 ? state.stepStart : event.time;
	const key = dayKeyOf(initiated);
	if (key === null) return state;
	const data = event.data;
	const buckets = billedBucketsOf(data?.usage);
	const prev = state.days[key];
	let cost = prev?.cost;
	if (buckets !== null && state.model !== void 0) cost = addBilledUsage(cost, state.provider ?? "", state.model, initiated, buckets);
	const turn = typeof data?.turn === "number" && Number.isFinite(data.turn) ? data.turn : void 0;
	const newTurn = turn !== void 0 && turn !== state.lastTurn;
	const turns = (prev?.turns ?? 0) + (newTurn ? 1 : 0);
	const next = withDayEntry(state, key, {
		tokens: (prev === void 0 ? 0 : prev.tokens) + (buckets === null ? 0 : buckets.uncached + buckets.cacheRead + buckets.cacheWrite + buckets.output),
		requests: (prev === void 0 ? 0 : prev.requests) + 1,
		...cost !== void 0 ? { cost } : {},
		...turns > 0 ? { turns } : {},
		...prev?.toolCalls !== void 0 ? { toolCalls: prev.toolCalls } : {},
		...prev?.toolsMs !== void 0 ? { toolsMs: prev.toolsMs } : {},
		...prev?.wallMs !== void 0 ? { wallMs: prev.wallMs } : {},
		...prev?.skills !== void 0 ? { skills: prev.skills } : {},
		...prev?.tools !== void 0 ? { tools: prev.tools } : {},
		...prev?.cmds !== void 0 ? { cmds: prev.cmds } : {}
	});
	return newTurn ? {
		...next,
		lastTurn: turn
	} : next;
}
function createContextActivityDefinition() {
	return {
		key: "metasteerContextActivity",
		stateSchema: activityStateSchema,
		init: () => ({ days: {} }),
		apply: (state, event) => applyActivity(state, event),
		wire: {
			viewSchema: contextActivitySchema,
			view: (state) => ({ days: Object.fromEntries(Object.entries(state.days).map(([k, v]) => [k, {
				...v,
				...v.cost !== void 0 ? { cost: copyCostUsage(v.cost) } : {},
				...v.skills !== void 0 ? { skills: copyTallies(v.skills) } : {},
				...v.tools !== void 0 ? { tools: copyTallies(v.tools) } : {},
				...v.cmds !== void 0 ? { cmds: copyTallies(v.cmds) } : {}
			}])) })
		},
		stateVersion: 6
	};
}
function copyTallies(table) {
	return Object.fromEntries(Object.entries(table).map(([name, tally]) => [name, { ...tally }]));
}
//#endregion
//#region src/integrations/metasteer-context/shared/attachment.ts
const EXTENSION_IMAGE = /* @__PURE__ */ new Set([
	"png",
	"jpg",
	"jpeg",
	"gif",
	"webp",
	"bmp",
	"ico",
	"svg"
]);
function leafNameOf(name) {
	return name.slice(Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\")) + 1);
}
function attachmentExtension(name) {
	const base = leafNameOf(name);
	const dot = base.lastIndexOf(".");
	return dot < 0 ? "" : base.slice(dot + 1).toLowerCase();
}
function isImageName(name) {
	return EXTENSION_IMAGE.has(attachmentExtension(name));
}
function numOf(value) {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : void 0;
}
function dimensionsOf(value) {
	if (value === null || typeof value !== "object") return void 0;
	const dims = value;
	const width = numOf(dims.width);
	const height = numOf(dims.height);
	return width !== void 0 && height !== void 0 ? {
		width,
		height
	} : void 0;
}
function attachmentOf(block) {
	if (block === null || typeof block !== "object") return null;
	const b = block;
	const spelling = typeof b.type === "string" ? b.type : b.kind;
	if (spelling !== "image" && spelling !== "file") return null;
	if (b.attachment === null || typeof b.attachment !== "object") return null;
	const a = b.attachment;
	if (typeof a.attachmentId !== "string" || a.attachmentId === "") return null;
	const name = typeof a.name === "string" && a.name !== "" ? a.name : void 0;
	const bytes = numOf(a.bytes);
	if (spelling === "file") return {
		kind: "file",
		attachmentId: a.attachmentId,
		...name !== void 0 ? { name } : {},
		...bytes !== void 0 ? { bytes } : {}
	};
	const origDims = dimensionsOf(a.originalDimensions);
	const width = numOf(a.width);
	const height = numOf(a.height);
	const mediaType = typeof a.mediaType === "string" && a.mediaType !== "" ? a.mediaType : void 0;
	return {
		kind: "image",
		attachmentId: a.attachmentId,
		...name !== void 0 ? { name } : {},
		...mediaType !== void 0 ? { mediaType } : {},
		...bytes !== void 0 ? { bytes } : {},
		...width !== void 0 ? { width } : {},
		...height !== void 0 ? { height } : {},
		...origDims !== void 0 ? { originalDimensions: origDims } : {}
	};
}
//#endregion
//#region src/integrations/metasteer-context/host/coldRead.ts
const HIGH_WATER = 2 / 3;
function v8Reading() {
	const stats = getHeapStatistics();
	return {
		used: stats.used_heap_size,
		limit: stats.heap_size_limit
	};
}
const noop = () => {};
function makeColdReadGate(reading = v8Reading) {
	const clear = () => {
		try {
			const { used, limit } = reading();
			if (!Number.isFinite(used) || !Number.isFinite(limit) || limit <= 0) return true;
			return used < limit * HIGH_WATER;
		} catch {
			return true;
		}
	};
	let tail = Promise.resolve();
	return { admit(read) {
		const run = tail.then(() => clear() ? read() : void 0);
		tail = run.then(noop, noop);
		return run;
	} };
}
//#endregion
//#region src/integrations/metasteer-context/host/connection.ts
function fetchRouteRegistrar(connection) {
	return typeof connection?.fetch?.register === "function" ? connection.fetch.register.bind(connection.fetch) : void 0;
}
function registerPostRoute(c, connection, path, fetch, label) {
	const register = fetchRouteRegistrar(connection);
	if (register === void 0) return false;
	try {
		c.effect(() => register({
			path,
			methods: ["POST"],
			requestBody: "buffered",
			fetch
		}), label);
	} catch {
		return false;
	}
	return true;
}
//#endregion
//#region src/integrations/metasteer-context/host/attachment.ts
const ATTACHMENT_ROUTE = "/api/metasteer-context/attachment";
const IMAGE_MEDIA_EXTENSION = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/webp": "webp",
	"image/gif": "gif"
};
function reply$5(value) {
	return Response.json(value, { headers: { "cache-control": "no-store" } });
}
function failure$5(code, message) {
	return reply$5({
		ok: false,
		error: {
			code,
			message
		}
	});
}
function asRecord$2(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
}
const WALK_MAX_DEPTH = 8;
function attachmentIn(value, id, depth) {
	if (depth > WALK_MAX_DEPTH) return null;
	if (Array.isArray(value)) {
		for (const item of value) {
			const hit = attachmentIn(item, id, depth + 1);
			if (hit !== null) return hit;
		}
		return null;
	}
	if (value === null || typeof value !== "object") return null;
	const ref = attachmentOf(value);
	if (ref !== null && ref.attachmentId === id) return ref;
	for (const child of Object.values(value)) {
		const hit = attachmentIn(child, id, depth + 1);
		if (hit !== null) return hit;
	}
	return null;
}
function referencedAttachmentOf(events, attachmentId) {
	for (const entry of events) try {
		const hit = attachmentIn(entry, attachmentId, 0);
		if (hit !== null) return hit;
	} catch {}
	return null;
}
function imagePreviewNameOf(ref) {
	const leaf = leafNameOf(ref.name ?? "");
	if (leaf !== "" && isImageName(leaf)) return leaf;
	const extension = ref.mediaType !== void 0 ? IMAGE_MEDIA_EXTENSION[ref.mediaType] : void 0;
	return extension === void 0 ? null : `attachment.${extension}`;
}
function previewAliasDirOf(objectPath) {
	const root = dirname(dirname(dirname(objectPath)));
	if (basename(root) !== "v1" || basename(dirname(root)) !== "attachments") return null;
	return join(dirname(dirname(root)), "cache", "metasteer-context", "previews");
}
function filePathOf(store, ref) {
	if (typeof store?.fileHostPath !== "function") return null;
	try {
		const path = store.fileHostPath({
			attachmentId: ref.attachmentId,
			name: ref.name ?? "",
			bytes: ref.bytes ?? 0
		});
		return typeof path === "string" && path !== "" ? path : null;
	} catch {
		return null;
	}
}
async function imageAliasOf(store, ref) {
	if (typeof store?.imageHostPath !== "function") return null;
	let objectPath;
	try {
		objectPath = store.imageHostPath({
			attachmentId: ref.attachmentId,
			...ref.mediaType !== void 0 ? { mediaType: ref.mediaType } : {},
			...ref.bytes !== void 0 ? { bytes: ref.bytes } : {},
			...ref.width !== void 0 ? { width: ref.width } : {},
			...ref.height !== void 0 ? { height: ref.height } : {},
			...ref.name !== void 0 ? { name: ref.name } : {}
		});
	} catch {
		return null;
	}
	if (typeof objectPath !== "string" || objectPath === "") return null;
	const name = imagePreviewNameOf(ref);
	if (name === null) return null;
	const directory = previewAliasDirOf(objectPath);
	if (directory === null) return null;
	const alias = join(directory, basename(dirname(objectPath)), basename(objectPath), name);
	try {
		await mkdir(dirname(alias), { recursive: true });
		try {
			await link(objectPath, alias);
		} catch (err) {
			if (!(err instanceof Error && "code" in err && err.code === "EEXIST")) await copyFile(objectPath, alias);
		}
		return alias;
	} catch {
		return null;
	}
}
async function previewPathOf(store, ref) {
	return ref.kind === "file" ? filePathOf(store, ref) : await imageAliasOf(store, ref);
}
function watchAttachmentChannel(ctx, coldReads = makeColdReadGate()) {
	ctx.inject(["connection"], (c) => {
		const handler = async (request) => {
			let sessionId;
			let attachmentId;
			try {
				const body = asRecord$2(await request.json());
				sessionId = body?.sessionId;
				attachmentId = body?.attachmentId;
			} catch {
				return failure$5("metasteer-context/bad-request", "body is not JSON");
			}
			if (typeof sessionId !== "string" || sessionId === "") return failure$5("metasteer-context/bad-request", "missing sessionId");
			if (typeof attachmentId !== "string" || attachmentId === "") return failure$5("metasteer-context/bad-request", "missing attachmentId");
			try {
				const query = ctx.get("sessionQuery");
				const observe = typeof query?.observeSession === "function" ? query.observeSession.bind(query) : void 0;
				if (observe === void 0) return reply$5({
					ok: true,
					value: null
				});
				const store = ctx.get("attachments");
				return reply$5({
					ok: true,
					value: await coldReads.admit(async () => {
						const observation = await observe(sessionId, { projectionMode: "none" });
						try {
							const events = observation?.events;
							if (!Array.isArray(events)) return null;
							const ref = referencedAttachmentOf(events, attachmentId);
							if (ref === null) return null;
							const path = await previewPathOf(store, ref);
							return path === null ? null : { path };
						} finally {
							const dispose = observation?.[Symbol.dispose];
							if (typeof dispose === "function") dispose.call(observation);
						}
					}) ?? null
				});
			} catch (err) {
				return failure$5("gateway/internal", err instanceof Error ? err.message : String(err));
			}
		};
		registerPostRoute(c, c.get("connection"), ATTACHMENT_ROUTE, handler, "metasteer-context: attachment route");
	});
}
function mcpServerOf(name) {
	if (!name.startsWith("mcp__")) return void 0;
	const cut = name.lastIndexOf("__");
	if (cut < 5) return void 0;
	const server = name.slice(5, cut);
	return server.length > 0 ? server : void 0;
}
function mcpSourceOf(name) {
	const server = mcpServerOf(name);
	return server !== void 0 ? `mcp:${server}` : void 0;
}
function pinnedSourceOf(name) {
	return FIRST_PARTY_SOURCES[name];
}
const FIRST_PARTY_SOURCES = Object.freeze({
	read: "@deepseek-ai/dsh-tool-fs",
	write: "@deepseek-ai/dsh-tool-fs",
	edit: "@deepseek-ai/dsh-tool-fs",
	read_image: "@deepseek-ai/dsh-tool-fs",
	glob: "@deepseek-ai/dsh-tool-fs-search",
	grep: "@deepseek-ai/dsh-tool-fs-search",
	str_replace_editor: "@deepseek-ai/dsh-tool-str-replace-editor",
	bash: "@deepseek-ai/dsh-tool-bash",
	pwsh: "@deepseek-ai/dsh-tool-pwsh",
	web_search: "@deepseek-ai/dsh-tool-web",
	web_fetch: "@deepseek-ai/dsh-tool-web",
	job_output: "@deepseek-ai/dsh-tool-jobs",
	job_list: "@deepseek-ai/dsh-tool-jobs",
	job_kill: "@deepseek-ai/dsh-tool-jobs",
	ask_user_question: "@deepseek-ai/dsh-tool-ask-user",
	plan: "@deepseek-ai/dsh-plan-mode",
	exit_plan_mode: "@deepseek-ai/dsh-plan-mode",
	skill: "@deepseek-ai/dsh-tool-skill",
	todo_write: "@deepseek-ai/dsh-tool-todo",
	subagent: "@deepseek-ai/dsh-tool-subagent",
	subagent_fork: "@deepseek-ai/dsh-tool-subagent",
	send_message: "@deepseek-ai/dsh-tool-subagent-control",
	interrupt_agent: "@deepseek-ai/dsh-tool-subagent-control",
	list_agents: "@deepseek-ai/dsh-tool-subagent-control",
	ralph: "@deepseek-ai/dsh-tool-ralph",
	workflow: "@deepseek-ai/dsh-tool-workflow",
	run_code: "@deepseek-ai/dsh-tools",
	schedule_create: "@deepseek-ai/dsh-schedule",
	schedule_list: "@deepseek-ai/dsh-schedule",
	schedule_delete: "@deepseek-ai/dsh-schedule",
	create_goal: "@deepseek-ai/dsh-tool-goal",
	get_goal: "@deepseek-ai/dsh-tool-goal",
	update_goal: "@deepseek-ai/dsh-tool-goal",
	lsp: "@deepseek-ai/dsh-tool-lsp"
});
//#endregion
//#region src/integrations/metasteer-context/host/attribution.ts
const selfUrl = normalize(fileURLToPath(import.meta.url));
const packageCache = /* @__PURE__ */ new Map();
function packageNameFrom(file) {
	let dir = dirname(file);
	for (let depth = 0; depth < 12; depth++) {
		const cached = packageCache.get(dir);
		if (cached !== void 0) return cached;
		const packageFile = join(dir, "package.json");
		if (existsSync(packageFile)) try {
			const name = JSON.parse(readFileSync(packageFile, "utf8")).name;
			if (typeof name === "string" && name) {
				packageCache.set(dir, name);
				return name;
			}
		} catch {}
		const parent = dirname(dir);
		packageCache.set(dir, void 0);
		if (parent === dir) return void 0;
		dir = parent;
	}
}
const FRAME_POSITION = /:\d+:\d+$/;
const CORDIS_ORIGINAL = Symbol.for("cordis.original");
function rawInstanceOf(tools) {
	return tools?.[CORDIS_ORIGINAL] ?? tools;
}
const selfPackage = packageNameFrom(selfUrl);
function callerPackageFrom(stack) {
	if (!stack) return void 0;
	for (const raw of stack.split("\n").slice(1)) {
		let line = raw.trim();
		if (!line.startsWith("at ")) continue;
		line = line.slice(3);
		if (line.startsWith("async ")) line = line.slice(6);
		line = line.replace(/\)\s*$/, "");
		const position = FRAME_POSITION.exec(line);
		if (!position) continue;
		let target = line.slice(0, -position[0].length);
		if (target.includes("(")) target = target.slice(target.lastIndexOf("(") + 1);
		if (target.startsWith("file://")) try {
			target = normalize(fileURLToPath(target));
		} catch {
			continue;
		}
		else if (!/^[A-Za-z]:[\\/]/.test(target) && !target.startsWith("/") && !target.startsWith("\\\\")) continue;
		else target = normalize(target);
		if (target === selfUrl) continue;
		const name = packageNameFrom(target);
		if (name !== void 0 && name !== selfPackage) return name;
	}
}
function createToolAttribution(ctx) {
	const live = /* @__PURE__ */ new Map();
	const wrapped = /* @__PURE__ */ new WeakSet();
	const self = ctx.fiber.name;
	let lastReader;
	const patched = [];
	const wrapInstance = (tools) => {
		if (!tools || typeof tools !== "object" || wrapped.has(tools)) return;
		const register = tools.register;
		if (typeof register !== "function") return;
		wrapped.add(tools);
		const original = register.attributedOriginal ?? register;
		if (typeof original !== "function") return;
		const instance = tools;
		const wrappedRegister = function(definition) {
			const toolName = definition?.name;
			let owner = lastReader;
			if (!owner || owner === "root" || owner === self) owner = callerPackageFrom((/* @__PURE__ */ new Error()).stack);
			const dispose = original.call(this, definition);
			if (typeof toolName === "string" && owner && owner !== "root" && owner !== self && owner !== selfPackage) {
				live.set(toolName, owner);
				if (typeof dispose === "function") return () => {
					try {
						return dispose();
					} finally {
						live.delete(toolName);
					}
				};
			}
			return dispose;
		};
		wrappedRegister.attributedOriginal = original;
		instance.register = wrappedRegister;
		patched.push(() => {
			if (instance.register === wrappedRegister) instance.register = original;
		});
	};
	ctx.on("internal/get", (reader, name, _error, next) => {
		if (name !== "tools") return next();
		const tools = next();
		lastReader = reader.fiber.name;
		wrapInstance(rawInstanceOf(tools));
		return tools;
	});
	ctx.effect(() => () => {
		for (const restore of patched.splice(0)) restore();
	}, "tools.register attribution");
	const toolsService = rawInstanceOf(ctx.get("tools", false));
	wrapInstance(toolsService);
	const boot = /* @__PURE__ */ new Set();
	try {
		const toolEntries = toolsService?.layers?.global?.tools;
		if (toolEntries !== void 0 && typeof toolEntries.entries === "function") for (const [name] of toolEntries.entries()) boot.add(name);
	} catch {}
	return { ownerOf: (name) => mcpSourceOf(name) ?? live.get(name) ?? pinnedSourceOf(name) ?? (boot.has(name) ? "<unknown-plugin>" : void 0) };
}
//#endregion
//#region src/integrations/metasteer-context/host/record.ts
function asRecord$1(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
}
//#endregion
//#region src/integrations/metasteer-context/host/balance.ts
const BALANCE_ROUTE = "/api/metasteer-context/balance";
const DEEPSEEK_PROVIDER = "deepseek-official";
const DEEPSEEK_SETTINGS_IDS = [
	"llm-deepseek",
	"web-deepseek-api",
	"web-search-deepseek"
];
const PUBLIC_BASE_URL = "https://api.deepseek.com";
const FETCH_TIMEOUT_MS$1 = 1e4;
function amountOf(value) {
	const n = typeof value === "string" ? Number(value) : value;
	return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : null;
}
function deepseekSettingsIds(ctx) {
	const ids = [];
	const llm = ctx.get("llm");
	if (typeof llm?.listConfigurableProviders === "function") try {
		const entries = llm.listConfigurableProviders();
		if (Array.isArray(entries)) for (const entry of entries) try {
			const record = asRecord$1(entry);
			if (record === null || record.provider !== DEEPSEEK_PROVIDER) continue;
			const id = record.settingsNs;
			if (typeof id === "string" && id !== "" && !ids.includes(id)) ids.push(id);
		} catch {
			continue;
		}
	} catch {}
	for (const id of DEEPSEEK_SETTINGS_IDS) if (!ids.includes(id)) ids.push(id);
	return ids;
}
function deepseekRowsOf(ctx) {
	const settings = ctx.get("settings");
	if (typeof settings?.describe !== "function") return [];
	let rows;
	try {
		rows = settings.describe({ redactSecrets: true });
	} catch {
		return [];
	}
	if (!Array.isArray(rows)) return [];
	const byId = /* @__PURE__ */ new Map();
	for (const row of rows) try {
		const record = asRecord$1(row);
		if (record === null) continue;
		const id = record.ns;
		const value = asRecord$1(record.value);
		if (typeof id !== "string" || value === null || byId.has(id)) continue;
		byId.set(id, value);
	} catch {
		continue;
	}
	const deepseekRows = [];
	for (const id of deepseekSettingsIds(ctx)) {
		const value = byId.get(id);
		if (value === void 0) continue;
		const apiKeyEnv = value.apiKeyEnv;
		if (typeof apiKeyEnv !== "string" || apiKeyEnv === "") continue;
		const baseURL = value.baseURL;
		deepseekRows.push({
			apiKeyEnv,
			baseURL: typeof baseURL === "string" && baseURL !== "" ? baseURL : void 0
		});
	}
	return deepseekRows;
}
function platformRootOf(baseURL) {
	if (baseURL === void 0) return PUBLIC_BASE_URL;
	try {
		const url = new URL(baseURL);
		if (url.protocol !== "https:" && url.protocol !== "http:") return PUBLIC_BASE_URL;
		return url.origin;
	} catch {
		return PUBLIC_BASE_URL;
	}
}
function accountMetadata() {
	return {
		version: "0.0.1",
		locale: "zh-CN",
		timezoneOffsetSeconds: -(/* @__PURE__ */ new Date()).getTimezoneOffset() * 60
	};
}
/** DSH 账号余额：`getBalance()` 返回 `{ status, value:[{currency,balance}], bonusWallets:[{currency,balance}] }`。 */
async function readAccountBalance(ctx) {
	const account = ctx.get("deepseekAccount", false);
	if (typeof account?.getBalance !== "function") return null;
	let snapshot;
	try {
		snapshot = await account.getBalance(accountMetadata());
	} catch {
		return null;
	}
	const record = asRecord$1(snapshot);
	if (record === null || record.status !== "ready") return null;
	const topUp = /* @__PURE__ */ new Map();
	const granted = /* @__PURE__ */ new Map();
	const wallets = Array.isArray(record.value) ? record.value : [];
	for (const raw of wallets) {
		const wallet = asRecord$1(raw);
		if (wallet === null) continue;
		const currency = typeof wallet.currency === "string" && wallet.currency !== "" ? wallet.currency : "CNY";
		const amount = amountOf(wallet.balance);
		if (amount === null) continue;
		topUp.set(currency, (topUp.get(currency) ?? 0) + amount);
	}
	const bonusWallets = Array.isArray(record.bonusWallets) ? record.bonusWallets : [];
	for (const raw of bonusWallets) {
		const wallet = asRecord$1(raw);
		if (wallet === null) continue;
		const currency = typeof wallet.currency === "string" && wallet.currency !== "" ? wallet.currency : "CNY";
		const amount = amountOf(wallet.balance);
		if (amount === null) continue;
		granted.set(currency, (granted.get(currency) ?? 0) + amount);
	}
	for (const currency of granted.keys()) if (!topUp.has(currency)) topUp.set(currency, 0);
	if (topUp.size === 0) return null;
	return {
		isAvailable: true,
		balances: [...topUp.entries()].map(([currency, toppedUp]) => {
			const bonus = granted.get(currency) ?? 0;
			return {
				currency,
				total: bonus + toppedUp,
				granted: bonus,
				toppedUp
			};
		})
	};
}
async function resolveFacts(ctx) {
	const credentials = ctx.get("credentials");
	const resolve = typeof credentials?.resolve === "function" ? credentials.resolve.bind(credentials) : void 0;
	if (resolve === void 0) return null;
	const tried = /* @__PURE__ */ new Set();
	for (const row of deepseekRowsOf(ctx)) {
		if (tried.has(row.apiKeyEnv)) continue;
		tried.add(row.apiKeyEnv);
		let hit;
		try {
			hit = await resolve(row.apiKeyEnv);
		} catch {
			continue;
		}
		const apiKey = typeof hit?.value === "string" ? hit.value : "";
		if (apiKey === "") continue;
		return {
			baseUrl: platformRootOf(row.baseURL),
			apiKey
		};
	}
	return null;
}
function balanceOfPayload(value) {
	const data = asRecord$1(value);
	if (data === null) return null;
	const infos = Array.isArray(data.balance_infos) ? data.balance_infos : [];
	const balances = [];
	for (const info of infos) try {
		const entry = asRecord$1(info);
		if (entry === null) continue;
		const currency = entry.currency;
		const granted = amountOf(entry.granted_balance);
		const toppedUp = amountOf(entry.topped_up_balance);
		if (typeof currency !== "string" || currency === "" || granted === null || toppedUp === null) continue;
		balances.push({
			currency,
			total: granted + toppedUp,
			granted,
			toppedUp
		});
	} catch {
		continue;
	}
	return balances.length > 0 ? {
		isAvailable: data.is_available === true,
		balances
	} : null;
}
const defaultFetcher$1 = (url, init) => fetch(url, init);
let fetcher$1 = defaultFetcher$1;
let inFlight = null;
async function readBalance(facts) {
	if (inFlight !== null) return inFlight;
	inFlight = (async () => {
		let value = null;
		try {
			const response = await fetcher$1(facts.baseUrl + "/user/balance", {
				headers: {
					accept: "application/json",
					authorization: "Bearer " + facts.apiKey
				},
				signal: AbortSignal.timeout(FETCH_TIMEOUT_MS$1)
			});
			if (response.ok) value = balanceOfPayload(await response.json());
		} catch {}
		return value;
	})();
	const settled = inFlight;
	try {
		return await settled;
	} finally {
		inFlight = null;
	}
}
function watchBalanceChannel(ctx) {
	ctx.inject(["connection"], (c) => {
		const handler = async () => {
			const fetchedAt = (/* @__PURE__ */ new Date()).toISOString();
			const accountValue = await readAccountBalance(ctx);
			if (accountValue !== null) return Response.json({
				ok: true,
				value: {
					...accountValue,
					source: "deepseek-account",
					fetchedAt
				}
			}, { headers: { "cache-control": "no-store" } });
			const facts = await resolveFacts(ctx);
			if (facts === null) return Response.json({
				ok: true,
				value: {
					isAvailable: false,
					balances: [],
					source: DEEPSEEK_PROVIDER,
					reason: "本机 Harness 尚未配置 DeepSeek API Key",
					fetchedAt
				}
			}, { headers: { "cache-control": "no-store" } });
			const value = await readBalance(facts);
			if (value === null) return Response.json({
				ok: true,
				value: {
					isAvailable: false,
					balances: [],
					source: DEEPSEEK_PROVIDER,
					reason: "DeepSeek 余额接口未返回可用余额（Key 失效、网络不可达或接口权限不足）",
					fetchedAt
				}
			}, { headers: { "cache-control": "no-store" } });
			return Response.json({
				ok: true,
				value: {
					...value,
					source: DEEPSEEK_PROVIDER,
					fetchedAt
				}
			}, { headers: { "cache-control": "no-store" } });
		};
		registerPostRoute(c, c.get("connection"), BALANCE_ROUTE, handler, "metasteer-context: balance route");
	});
}
//#endregion
//#region src/integrations/metasteer-context/host/backfill.ts
const BACKFILL_ROUTE = "/api/metasteer-context/backfill";
const MIN_REST_MS = 25;
const SLICE_EVENTS = 2e3;
const DEFAULT_PACING = {
	now: () => performance$1.now(),
	sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
	minRestMs: MIN_REST_MS,
	workBudgetMs: 8e3,
	roundPauseMs: 2e3
};
const UNSUPPORTED_FORMAT = "SessionFormatUnsupported";
function headerOf$2(record) {
	const header = asRecord$1(asRecord$1(record)?.header);
	if (header === null) return null;
	if (typeof header.id !== "string" || header.id === "") return null;
	return header;
}
const PROBE_KEYS = ["metasteerContextActivity", "metasteerContextTimeline"];
function servesRows(cache, header) {
	try {
		const values = asRecord$1(asRecord$1(cache.cachedSnapshot(header, PROBE_KEYS))?.values);
		return values !== null && values.metasteerContextActivity !== void 0 && values.metasteerContextTimeline !== void 0;
	} catch {
		return false;
	}
}
async function readColdLog(persistence, id, signal) {
	const handle = await persistence.open(id, "read", { signal });
	let events;
	try {
		const result = asRecord$1(await handle.read(0, void 0, { signal }))?.events;
		events = Array.isArray(result) ? result : [];
	} catch (error) {
		try {
			await handle.close();
		} catch {}
		throw error;
	}
	await handle.close();
	return {
		header: handle.header,
		inheritedEventCount: handle.inheritedEventCount,
		events: [...events, ...interruptedTurnClosers(events)]
	};
}
function isLive(sessions, id) {
	if (sessions === null || typeof sessions.get !== "function") return false;
	try {
		return sessions.get(id) !== void 0;
	} catch {
		return true;
	}
}
async function coldSnapshotSliced(ctx, faces, sessions, log, signal, rest, now) {
	const { header, inheritedEventCount, events } = log;
	let rows = {};
	let workMs = 0;
	for (let end = SLICE_EVENTS;; end += SLICE_EVENTS) {
		const last = end >= events.length;
		const started = now();
		rows = asRecord$1(faces.restore(rows, last ? events : events.slice(0, end), 0, header, inheritedEventCount))?.checkpoint ?? {};
		const sliceCost = now() - started;
		workMs += sliceCost;
		if (last) break;
		await rest(sliceCost);
		if (signal.aborted) return {
			outcome: "aborted",
			workMs
		};
	}
	let prepared;
	try {
		prepared = faces.prepare(header.id, {
			seed: events,
			meta: structuredClone(header),
			inheritedEventCount,
			eventState: "shared-frozen"
		});
	} catch (error) {
		if (isLive(sessions, header.id)) return {
			outcome: "live",
			workMs
		};
		throw error;
	}
	faces.hydrate(prepared, rows, events, 0);
	try {
		await faces.write(prepared);
	} catch (error) {
		ctx.logger.warn(`metasteer-context: projection backfill write-back for "${header.id}" failed (cache stays stale): ${messageOf$1(error)}`);
	}
	return {
		outcome: "done",
		workMs
	};
}
function isUnsupportedFormat(error) {
	try {
		return String(asRecord$1(error)?.name).startsWith(UNSUPPORTED_FORMAT);
	} catch {
		return false;
	}
}
function messageOf$1(error) {
	try {
		return String(error);
	} catch {
		return "unprintable error";
	}
}
function watchActivityBackfill(ctx, coldReads = makeColdReadGate(), pacing = DEFAULT_PACING) {
	let requested = false;
	let started = false;
	let launch = null;
	const tryLaunch = () => {
		if (!requested || started || launch === null) return;
		started = true;
		launch();
	};
	const routeFiber = ctx.inject(["connection"], (c) => {
		const handler = () => {
			requested = true;
			tryLaunch();
			return Response.json({ ok: true }, { headers: { "cache-control": "no-store" } });
		};
		registerPostRoute(c, c.get("connection"), BACKFILL_ROUTE, handler, "metasteer-context: backfill route");
	});
	const runnerFiber = ctx.inject([
		"sessionQuery",
		"sessionProjectionCache",
		"sessionPersistence",
		"sessions"
	], (raw) => {
		const injected = raw;
		const query = asRecord$1(injected.sessionQuery);
		const cache = asRecord$1(injected.sessionProjectionCache);
		const persistence = asRecord$1(injected.sessionPersistence);
		if (query === null || typeof query.listSessions !== "function") return;
		if (cache === null || typeof cache.cachedSnapshot !== "function" || typeof cache.coldSnapshot !== "function") return;
		if (persistence === null || typeof persistence.open !== "function") return;
		const sessions = asRecord$1(injected.sessions);
		const registry = asRecord$1(ctx.sessionProjections);
		const sliceFaces = registry !== null && typeof registry.restore === "function" && typeof registry.hydrate === "function" && sessions !== null && typeof sessions.prepare === "function" && typeof cache.write === "function" ? {
			restore: registry.restore.bind(registry),
			hydrate: registry.hydrate.bind(registry),
			prepare: sessions.prepare.bind(sessions),
			write: cache.write.bind(cache)
		} : null;
		const abort = new AbortController();
		const run = async () => {
			const listed = await query.listSessions(abort.signal);
			if (!Array.isArray(listed)) return;
			let folded = 0;
			let refused = 0;
			let paused = false;
			let roundWork = 0;
			const sleep = async (ms) => {
				if (abort.signal.aborted) return;
				let onAbort;
				try {
					await Promise.race([pacing.sleep(ms), new Promise((resolve) => {
						onAbort = () => {
							resolve();
						};
						abort.signal.addEventListener("abort", onAbort, { once: true });
					})]);
				} finally {
					abort.signal.removeEventListener("abort", onAbort);
				}
			};
			const rest = async (costMs) => {
				roundWork += costMs;
				if (roundWork >= pacing.workBudgetMs) {
					roundWork = 0;
					ctx.logger.info(`metasteer-context: projection backfill pausing after ${Math.round(pacing.workBudgetMs / 1e3)}s of fold work; resuming in ${Math.round(pacing.roundPauseMs / 1e3)}s`);
					await sleep(pacing.roundPauseMs);
					return;
				}
				await sleep(Math.max(pacing.minRestMs, costMs));
			};
			for (const record of listed) {
				if (abort.signal.aborted) return;
				const header = headerOf$2(record);
				if (header === null || typeof header.cwd !== "string") continue;
				if (isLive(sessions, header.id)) continue;
				if (servesRows(cache, header)) continue;
				const started = pacing.now();
				let slicedWorkMs = 0;
				try {
					const admitted = await coldReads.admit(async () => {
						const log = await readColdLog(persistence, header.id, abort.signal);
						if (sliceFaces !== null && log.events.length > SLICE_EVENTS) {
							const sliced = await coldSnapshotSliced(ctx, sliceFaces, sessions, log, abort.signal, rest, pacing.now);
							slicedWorkMs = sliced.workMs;
							return sliced.outcome;
						}
						cache.coldSnapshot(log.header, log.inheritedEventCount, log.events);
						return "done";
					});
					if (admitted === void 0) {
						paused = true;
						break;
					}
					if (admitted === "aborted") return;
					if (admitted === "done") folded++;
				} catch (error) {
					if (isUnsupportedFormat(error)) {
						refused++;
						ctx.logger.debug(`metasteer-context: projection backfill skipped "${header.id}" (${messageOf$1(error)})`);
					} else ctx.logger.warn(`metasteer-context: projection backfill skipped "${header.id}" (${messageOf$1(error)})`);
				}
				await rest(Math.max(0, pacing.now() - started - slicedWorkMs));
			}
			if (folded > 0) ctx.logger.info(`metasteer-context: projection rows backfilled for ${folded} session(s)`);
			if (paused) ctx.logger.info("metasteer-context: projection backfill stopped early under heap pressure (remaining sessions refold on their next live activity)");
			if (refused > 0) ctx.logger.info(`metasteer-context: projection backfill skipped ${refused} session(s) (legacy log format is not migratable; sources left unchanged)`);
		};
		launch = () => {
			run().catch((error) => {
				if (!abort.signal.aborted) ctx.logger.warn(`metasteer-context: projection backfill stopped early (${messageOf$1(error)})`);
			});
		};
		tryLaunch();
		return () => {
			abort.abort();
		};
	});
	return () => {
		for (const fiber of [routeFiber, runnerFiber]) fiber?.dispose?.();
	};
}
//#endregion
//#region src/integrations/metasteer-context/host/commandPages.ts
const COMMANDS_ROUTE = "/api/metasteer-context/commands";
const PAGE_LIMIT = 400;
const PAGE_LIMIT_MAX = 1e3;
const FOLD_YIELD_EVENTS = 1e3;
const STATE_CACHE_MAX = 2;
function reply$4(value) {
	return Response.json(value, { headers: { "cache-control": "no-store" } });
}
function failure$4(code, message) {
	return reply$4({
		ok: false,
		error: {
			code,
			message
		}
	});
}
function revisionOf$2(observation) {
	const revision = observation.revision;
	return typeof revision === "string" && revision !== "" ? revision : void 0;
}
function cursorOf(observation) {
	const cursor = observation.cursor;
	return typeof cursor === "number" && Number.isFinite(cursor) ? cursor : -1;
}
function reusable$1(entry, live, revision, cursor, persistence) {
	if (entry === void 0 || entry.live !== live || entry.cursor > cursor) return false;
	return live || entry.revision === revision && entry.persistence === persistence;
}
function pageOf(state, beforeSeq, limit) {
	const older = [];
	for (const rec of state.commands) if (beforeSeq === void 0 || rec.seq < beforeSeq) older.push(rec);
	older.sort((a, b) => a.seq - b.seq);
	return {
		commands: (older.length > limit ? older.slice(older.length - limit) : older).map(serveCommand),
		atStart: older.length <= limit,
		total: state.commands.length
	};
}
async function readPage(observation, beforeSeq, limit, bounds, cache, sessionId, persistence) {
	const live = observation.source === "live";
	const revision = live ? void 0 : revisionOf$2(observation);
	const cursor = cursorOf(observation);
	const keyed = live || revision !== void 0;
	const cached = cache.get(sessionId);
	const reuse = keyed && reusable$1(cached, live, revision, cursor, persistence);
	let state = reuse && cached !== void 0 ? cached.state : createTimelineState();
	let cut = reuse && cached !== void 0 ? cached.cursor : -1;
	if (cut < cursor) {
		if (!Array.isArray(observation.events)) return null;
		const fullBounds = {
			...bounds,
			maxCommands: Number.MAX_SAFE_INTEGER
		};
		let folded = 0;
		for (let i = cut + 1; i < observation.events.length && i <= cursor; i++) {
			state = applyTimeline(state, observation.events[i], fullBounds);
			cut = i;
			if (++folded % FOLD_YIELD_EVENTS === 0) await new Promise((resolve) => setTimeout(resolve, 0));
		}
	}
	if (keyed) {
		cache.delete(sessionId);
		cache.set(sessionId, {
			live,
			persistence,
			...revision !== void 0 ? { revision } : {},
			cursor: cut,
			state
		});
		for (const oldest of cache.keys()) {
			if (cache.size <= STATE_CACHE_MAX) break;
			cache.delete(oldest);
		}
	}
	return pageOf(state, beforeSeq, limit);
}
function watchCommandPageChannel(ctx, bounds, coldReads = makeColdReadGate()) {
	const cache = /* @__PURE__ */ new Map();
	ctx.inject(["connection", "sessionQuery"], (c) => {
		const query = c.get("sessionQuery");
		const observe = typeof query?.observeSession === "function" ? query.observeSession.bind(query) : void 0;
		if (observe === void 0) return;
		const handler = async (request) => {
			let sessionId;
			let beforeSeq;
			let limit;
			try {
				const body = await request.json();
				if (body !== null && typeof body === "object") {
					sessionId = body.sessionId;
					beforeSeq = body.beforeSeq;
					limit = body.limit;
				}
			} catch {
				return failure$4("metasteer-context/bad-request", "body is not JSON");
			}
			if (typeof sessionId !== "string" || sessionId === "") return failure$4("metasteer-context/bad-request", "missing sessionId");
			if (beforeSeq !== void 0 && (typeof beforeSeq !== "number" || !Number.isFinite(beforeSeq) || beforeSeq < 0)) return failure$4("metasteer-context/bad-request", "beforeSeq must be a non-negative number");
			const pageSize = typeof limit === "number" && Number.isFinite(limit) ? Math.min(PAGE_LIMIT_MAX, Math.max(1, Math.floor(limit))) : PAGE_LIMIT;
			try {
				const persistence = c.get("sessionPersistence");
				return reply$4({
					ok: true,
					value: await coldReads.admit(async () => {
						const observation = await observe(sessionId, { projectionMode: "none" });
						if (observation === null || typeof observation !== "object") return null;
						try {
							return await readPage(observation, beforeSeq, pageSize, bounds, cache, sessionId, persistence);
						} finally {
							const dispose = observation[Symbol.dispose];
							if (typeof dispose === "function") dispose.call(observation);
						}
					}) ?? null
				});
			} catch (err) {
				return failure$4("gateway/internal", err instanceof Error ? err.message : String(err));
			}
		};
		registerPostRoute(c, c.get("connection"), COMMANDS_ROUTE, handler, "metasteer-context: command page route");
	});
}
//#endregion
//#region src/integrations/metasteer-context/host/detailShadow.ts
const FOLD_LOG_YIELD_EVENTS = 1e3;
const SHADOW_ENTRIES_MAX = 8;
const SHADOW_BUFFER_MAX = 512;
function seqOf(event) {
	return typeof event?.seq === "number" ? event.seq : -1;
}
function isEvent(event) {
	return event !== null && typeof event === "object" && typeof event.type === "string";
}
async function foldLog(events, bounds, aborted) {
	let state = createTimelineState();
	let lastSeq = -1;
	let folded = 0;
	for (const raw of events) {
		if (isEvent(raw)) {
			state = applyTimeline(state, raw, bounds);
			lastSeq = Math.max(lastSeq, seqOf(raw));
		}
		if (++folded % FOLD_LOG_YIELD_EVENTS === 0) {
			await new Promise((resolve) => setTimeout(resolve, 0));
			if (aborted?.() === true) break;
		}
	}
	return {
		state,
		lastSeq
	};
}
var DetailShadow = class {
	bounds;
	coldReads;
	observeOf;
	entries = /* @__PURE__ */ new Map();
	ticks = 0;
	constructor(ctx, bounds, coldReads, observeOf) {
		this.bounds = bounds;
		this.coldReads = coldReads;
		this.observeOf = observeOf;
		ctx.effect(() => () => {
			this.entries.clear();
		}, "metasteer-context.detailShadow");
		ctx.on("session/event", (session, event) => {
			if (typeof session.id !== "string") return;
			this.advance(session.id, event);
		});
		ctx.on("session/disposed", (session) => {
			if (typeof session.id === "string") this.entries.delete(session.id);
		});
	}
	advance(id, event) {
		const entry = this.entries.get(id);
		if (entry === void 0 || !isEvent(event)) return;
		if (entry.state !== null) {
			const seq = seqOf(event);
			if (seq <= entry.stateSeq) return;
			entry.state = applyTimeline(entry.state, event, this.bounds);
			entry.stateSeq = seq;
			return;
		}
		if (entry.buffer.length >= SHADOW_BUFFER_MAX) {
			this.entries.delete(id);
			return;
		}
		entry.buffer.push(event);
	}
	async stateOf(id) {
		let entry = this.entries.get(id);
		if (entry === void 0) {
			entry = {
				state: null,
				buffer: [],
				seed: null,
				touched: this.ticks,
				stateSeq: -1
			};
			this.entries.set(id, entry);
			entry.seed = this.seed(id, entry);
			this.evict(id);
		}
		entry.touched = ++this.ticks;
		await entry.seed;
		return this.entries.get(id) === entry ? entry.state : null;
	}
	evict(keep) {
		while (this.entries.size > SHADOW_ENTRIES_MAX) {
			let oldest;
			let oldestTick = Number.POSITIVE_INFINITY;
			for (const [id, entry] of this.entries) {
				if (id === keep || entry.state === null) continue;
				if (entry.touched < oldestTick) {
					oldest = id;
					oldestTick = entry.touched;
				}
			}
			if (oldest === void 0) return;
			this.entries.delete(oldest);
		}
	}
	async seed(id, entry) {
		try {
			const observe = this.observeOf();
			if (observe === void 0) {
				this.entries.delete(id);
				return;
			}
			const observation = await this.coldReads.admit(() => observe(id, { projectionMode: "none" }));
			if (this.entries.get(id) !== entry) return;
			if (observation === void 0) {
				this.entries.delete(id);
				return;
			}
			const events = asRecord$1(observation)?.events;
			if (!Array.isArray(events)) {
				this.entries.delete(id);
				return;
			}
			const folded = await foldLog(events, this.bounds, () => this.entries.get(id) !== entry);
			if (this.entries.get(id) !== entry) return;
			let { state, lastSeq } = folded;
			for (const raw of entry.buffer) {
				const seq = seqOf(raw);
				if (seq <= lastSeq) continue;
				state = applyTimeline(state, raw, this.bounds);
				lastSeq = seq;
			}
			entry.state = state;
			entry.stateSeq = lastSeq;
			entry.buffer = [];
		} catch (error) {
			this.entries.delete(id);
			throw error;
		}
	}
};
function observeFaceOf(ctx) {
	const query = ctx.get("sessionQuery");
	const observe = typeof query?.observeSession === "function" ? query.observeSession.bind(query) : void 0;
	return observe !== void 0 ? (id, options) => observe(id, options) : void 0;
}
const PAYLOAD_CACHE_MAX = 4;
function revisionOf$1(observation) {
	const revision = observation?.revision;
	return typeof revision === "string" && revision !== "" ? revision : void 0;
}
function headOfDetail(detail) {
	return {
		rev: detail.rev,
		head: detail.head
	};
}
function headPayloadOf(state) {
	return {
		rev: state.detailRev ?? 0,
		head: buildTimelineHead(state)
	};
}
function reply$3(value) {
	return Response.json(value, { headers: { "cache-control": "no-store" } });
}
function failure$3(code, message) {
	return reply$3({
		ok: false,
		error: {
			code,
			message
		}
	});
}
function watchDetailChannel(ctx, bounds, coldReads = makeColdReadGate(), sharedShadow) {
	const gate = { live: false };
	const payloads = /* @__PURE__ */ new Map();
	const shadow = sharedShadow ?? new DetailShadow(ctx, bounds, coldReads, () => observeFaceOf(ctx));
	ctx.inject(["connection", "sessions"], (c) => {
		const sessions = c.get("sessions");
		const getSession = typeof sessions?.get === "function" ? sessions.get.bind(sessions) : void 0;
		if (getSession === void 0) return;
		const projections = ctx.sessionProjections;
		const handler = async (request) => {
			let sessionId;
			let headOnly = false;
			try {
				const body = await request.json();
				sessionId = body !== null && typeof body === "object" ? body.sessionId : void 0;
				headOnly = body !== null && typeof body === "object" && body.head === true;
			} catch {
				return failure$3("metasteer-context/bad-request", "body is not JSON");
			}
			if (typeof sessionId !== "string" || sessionId === "") return failure$3("metasteer-context/bad-request", "missing sessionId");
			try {
				const session = getSession(sessionId);
				if (session !== void 0 && session !== null) {
					const state = projections.stateOf(session, "metasteerContextTimeline");
					if (state === void 0) return reply$3({
						ok: true,
						value: null
					});
					if (headOnly) return reply$3({
						ok: true,
						value: headPayloadOf(state)
					});
					const detailState = await shadow.stateOf(sessionId);
					if (detailState === null) return reply$3({
						ok: true,
						value: null
					});
					return reply$3({
						ok: true,
						value: buildTimelineDetail(detailState, bounds)
					});
				}
				const observe = observeFaceOf(ctx);
				if (observe === void 0) return reply$3({
					ok: true,
					value: null
				});
				return reply$3({
					ok: true,
					value: await coldReads.admit(async () => {
						const observation = await observe(sessionId, { projectionMode: "none" });
						try {
							const persistence = ctx.get("sessionPersistence");
							const revision = revisionOf$1(observation);
							if (revision !== void 0) {
								const hit = payloads.get(sessionId);
								if (hit !== void 0 && hit.revision === revision && hit.persistence === persistence) {
									payloads.delete(sessionId);
									payloads.set(sessionId, hit);
									return headOnly ? headOfDetail(hit.value) : hit.value;
								}
							}
							const events = asRecord$1(observation)?.events;
							if (!Array.isArray(events)) return null;
							const state = (await foldLog(events, bounds)).state;
							if (revision !== void 0) {
								const detail = buildTimelineDetail(state, bounds);
								payloads.delete(sessionId);
								payloads.set(sessionId, {
									persistence,
									revision,
									value: detail
								});
								for (const oldest of payloads.keys()) {
									if (payloads.size <= PAYLOAD_CACHE_MAX) break;
									payloads.delete(oldest);
								}
								return headOnly ? headOfDetail(detail) : detail;
							}
							if (headOnly) return headPayloadOf(state);
							return buildTimelineDetail(state, bounds);
						} finally {
							const dispose = observation?.[Symbol.dispose];
							if (typeof dispose === "function") dispose.call(observation);
						}
					}) ?? null
				});
			} catch (err) {
				return failure$3("gateway/internal", err instanceof Error ? err.message : String(err));
			}
		};
		if (!registerPostRoute(c, c.get("connection"), "/api/metasteer-context/detail", handler, "metasteer-context: detail route")) return;
		gate.live = true;
		return () => {
			gate.live = false;
		};
	});
	return gate;
}
//#endregion
//#region src/integrations/metasteer-context/shared/intelligence.ts
const CONTEXT_INTELLIGENCE_ENGINE_VERSION = "1.0.0";
//#endregion
//#region src/integrations/metasteer-context/host/intelligence.ts
const MEMORY_WEIGHTS = {
	recency: .25,
	importance: .3,
	relevance: .35,
	pin: .1
};
const TIER_BUDGETS = {
	working: 60,
	recall: 25,
	archival: 15
};
const TAU_SEQS = 40;
const MAX_LIVE_DOCS = 480;
const MAX_ARCHIVE_DOCS = 120;
const RECENT_TOOL_KEEP = 6;
const TOOL_PRUNE_RATIO = .85;
const STOP_WORDS = /* @__PURE__ */ new Set([
	"the",
	"and",
	"for",
	"that",
	"with",
	"this",
	"from",
	"have",
	"will",
	"into",
	"your",
	"about",
	"then",
	"than",
	"when",
	"what",
	"were",
	"been",
	"they",
	"them",
	"their",
	"there",
	"here",
	"just",
	"also",
	"only",
	"some",
	"more",
	"most",
	"very",
	"can",
	"could",
	"should",
	"would",
	"not",
	"are",
	"was",
	"but",
	"you",
	"our",
	"its",
	"it",
	"to",
	"of",
	"in",
	"on",
	"at",
	"is",
	"be",
	"as",
	"by",
	"or",
	"if",
	"an",
	"a",
	"do",
	"does",
	"did",
	"has",
	"had",
	"we",
	"us",
	"me",
	"my",
	"i"
]);
const DECISION_RE$1 = /\b(decided|decision|choose|chosen|adopted?|will use|root cause|fixed|solution|final|resolved)\b|决定|结论|采用|根因|修复|方案|最终|解决/iu;
const CONSTRAINT_RE$1 = /\b(must|never|must not|required|constraint|acceptance|do not|without|keep)\b|必须|严禁|禁止|约束|验收|不能|务必|保持/iu;
const QUESTION_RE$1 = /\b(todo|unresolved|open question|pending|tbd)\b|[?？]|待确认|未解决|待办|待定/iu;
const ERROR_RE$1 = /\b(error|failed|failure|exception|traceback|timeout|denied|refused)\b|报错|失败|异常|超时|拒绝/iu;
function clamp01$1(value) {
	return Math.max(0, Math.min(1, value));
}
function round$1(value, digits = 4) {
	const factor = 10 ** digits;
	return Math.round(value * factor) / factor;
}
function pct(part, total) {
	if (total <= 0) return 0;
	return round$1(part / total * 100, 2);
}
function nonNegative(value) {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}
function clip$2(text, max) {
	const clean = text.replace(/\s+/gu, " ").trim();
	if (clean.length <= max) return clean;
	return clean.slice(0, Math.max(0, max - 1)).trimEnd() + "…";
}
/** 中英文混合轻量分词：CJK 单字 + 双字组合，拉丁词按空白与标点切分。 */
function tokenizeContextText(text) {
	const normalized = text.normalize("NFKC").toLowerCase();
	const tokens = [];
	const cjkRuns = normalized.match(/[\u3400-\u9fff]+/gu) ?? [];
	for (const run of cjkRuns) {
		const chars = [...run];
		for (let i = 0; i < chars.length; i++) {
			const ch = chars[i];
			if (ch !== void 0) tokens.push(ch);
			const next = chars[i + 1];
			if (next !== void 0) tokens.push(ch + next);
		}
	}
	const latinRuns = normalized.replace(/[\u3400-\u9fff]+/gu, " ").split(/[^\p{L}\p{N}_./-]+/u);
	for (const raw of latinRuns) {
		const word = raw.replace(/^[._/-]+|[._/-]+$/gu, "");
		if (word.length === 0 || word.length > 64) continue;
		if (word.length < 2 && !/^\d+$/u.test(word)) continue;
		if (STOP_WORDS.has(word)) continue;
		tokens.push(word);
	}
	return tokens.slice(0, 512);
}
function termFrequency(tokens) {
	const tf = /* @__PURE__ */ new Map();
	for (const token of tokens) tf.set(token, (tf.get(token) ?? 0) + 1);
	return tf;
}
function nodeText(node) {
	if (typeof node.text === "string" && node.text.trim() !== "") return node.text;
	if (typeof node.skill === "string" && node.skill !== "") return `skill:${node.skill}`;
	if (typeof node.tool === "string" && node.tool !== "") return `tool:${node.tool}`;
	if (Array.isArray(node.calls) && node.calls.length > 0) return `calls:${node.calls.join(", ")}`;
	return node.cat;
}
function memoryKindOf(node) {
	if (node.cat === "tool") return "procedural";
	if (node.cat === "skill" || node.cat === "inject") return "semantic";
	if (node.cat === "assistant" && (node.calls?.length ?? 0) > 0 && !node.answerTokens) return "procedural";
	return "episodic";
}
function importanceOf(node, text) {
	const reasons = [];
	let value;
	switch (node.cat) {
		case "user":
			value = .82;
			reasons.push("user-intent");
			break;
		case "assistant":
			value = node.answerTokens !== void 0 || text !== "assistant" ? .62 : .42;
			reasons.push(node.answerTokens ? "assistant-answer" : "assistant-action");
			break;
		case "tool":
			value = node.err === true ? .72 : .24;
			reasons.push(node.err === true ? "tool-error" : "tool-output");
			break;
		case "inject":
			value = .56;
			reasons.push("injected-context");
			break;
		case "skill":
			value = .54;
			reasons.push("skill-instruction");
			break;
		default: value = .4;
	}
	if (text.length > 0 && DECISION_RE$1.test(text)) {
		value += .14;
		reasons.push("decision-signal");
	}
	if (text.length > 0 && CONSTRAINT_RE$1.test(text)) {
		value += .12;
		reasons.push("constraint-signal");
	}
	if (text.length > 0 && QUESTION_RE$1.test(text)) {
		value += .06;
		reasons.push("open-question");
	}
	if (node.err === true || text.length > 0 && ERROR_RE$1.test(text)) {
		value += .1;
		reasons.push("error-signal");
	}
	if (/(?:\/[\w.-]+){2,}|[A-Za-z]:\\[\w.-]+/u.test(text)) {
		value += .05;
		reasons.push("artifact-reference");
	}
	if (node.tokens >= 4e3 && node.cat === "tool" && node.err !== true) {
		value -= .06;
		reasons.push("large-raw-tool");
	}
	return {
		value: round$1(clamp01$1(value), 3),
		reasons: [...new Set(reasons)]
	};
}
function isPinned(node) {
	return node.cat === "user" || node.cat === "inject" || node.cat === "skill" || node.err === true;
}
function lookback(nodes, limit) {
	if (nodes.length <= limit) return nodes;
	return nodes.slice(nodes.length - limit);
}
function addSnippet(target, text, maxChars = 180) {
	const clean = clip$2(text, maxChars);
	if (clean === "") return;
	if (target.some((item) => item === clean || item.includes(clean) || clean.includes(item))) return;
	target.push(clean);
}
function matchingLines(text, matcher, limit = 3) {
	const lines = text.split(/\n+|(?<=[.!?。！？])\s+/u).map((line) => line.trim()).filter(Boolean);
	const matches = [];
	for (const line of lines) if (matcher.test(line)) {
		matches.push(line);
		if (matches.length >= limit) break;
	}
	if (matches.length === 0 && matcher.test(text)) matches.push(text);
	return matches;
}
function buildMemoryLedger(snapshot, docs) {
	const ledger = {
		goals: [],
		decisions: [],
		constraints: [],
		openQuestions: [],
		artifacts: [],
		openErrors: []
	};
	const ordered = [...docs.filter((doc) => doc.live)].sort((a, b) => b.node.seq - a.node.seq);
	for (const doc of ordered) {
		if (doc.node.cat !== "user") continue;
		addSnippet(ledger.goals, doc.text);
		if (ledger.goals.length >= 3) break;
	}
	for (const doc of ordered) {
		const text = doc.text;
		if (doc.node.cat === "assistant" && doc.node.text) for (const line of matchingLines(text, DECISION_RE$1, 2)) {
			addSnippet(ledger.decisions, line);
			if (ledger.decisions.length >= 4) break;
		}
		if (ledger.decisions.length >= 4) break;
	}
	for (const doc of ordered) {
		for (const line of matchingLines(doc.text, CONSTRAINT_RE$1, 2)) {
			addSnippet(ledger.constraints, line);
			if (ledger.constraints.length >= 4) break;
		}
		if (ledger.constraints.length >= 4) break;
	}
	for (const doc of ordered) {
		if (doc.node.cat !== "user" && doc.node.cat !== "assistant") continue;
		for (const line of matchingLines(doc.text, QUESTION_RE$1, 1)) {
			addSnippet(ledger.openQuestions, line);
			if (ledger.openQuestions.length >= 4) break;
		}
		if (ledger.openQuestions.length >= 4) break;
	}
	const artifacts = /* @__PURE__ */ new Map();
	for (const op of snapshot.fileOps ?? []) {
		if (!op.path) continue;
		const existing = artifacts.get(op.path);
		if (existing === void 0) {
			artifacts.set(op.path, {
				path: op.path,
				kind: op.kind,
				count: 1,
				lastSeq: op.seq,
				error: op.err
			});
			continue;
		}
		existing.count += 1;
		existing.lastSeq = Math.max(existing.lastSeq, op.seq);
		existing.error = existing.error || op.err;
		if (op.kind === "write" || op.kind === "read" && existing.kind === "search") existing.kind = op.kind;
	}
	ledger.artifacts = [...artifacts.values()].sort((a, b) => b.lastSeq - a.lastSeq).slice(0, 8);
	for (const doc of ordered) {
		if (doc.node.cat !== "tool") continue;
		if (!doc.error && !ERROR_RE$1.test(doc.preview)) continue;
		const entry = {
			seq: doc.node.seq,
			tokens: doc.tokens,
			preview: doc.preview,
			...doc.node.tool !== void 0 ? { tool: doc.node.tool } : {}
		};
		ledger.openErrors.push(entry);
		if (ledger.openErrors.length >= 5) break;
	}
	return ledger;
}
function buildComposition(snapshot) {
	const current = snapshot.current;
	return [
		{
			category: "system",
			tokens: nonNegative(current.system),
			sharePct: pct(current.system, current.total)
		},
		{
			category: "tools",
			tokens: nonNegative(current.tools),
			sharePct: pct(current.tools, current.total)
		},
		{
			category: "user",
			tokens: nonNegative(current.user),
			sharePct: pct(current.user, current.total)
		},
		{
			category: "inject",
			tokens: nonNegative(current.inject),
			sharePct: pct(current.inject, current.total)
		},
		{
			category: "skill",
			tokens: nonNegative(current.skill),
			sharePct: pct(current.skill, current.total)
		},
		{
			category: "assistant",
			tokens: nonNegative(current.assistant),
			sharePct: pct(current.assistant, current.total)
		},
		{
			category: "tool",
			tokens: nonNegative(current.tool),
			sharePct: pct(current.tool, current.total)
		}
	].filter((entry) => entry.tokens > 0);
}
function pressureLevel(utilization, total) {
	if (utilization !== null) {
		if (utilization >= .95) return "critical";
		if (utilization >= .82) return "high";
		if (utilization >= .62) return "moderate";
		return "low";
	}
	if (total >= 192e3) return "critical";
	if (total >= 96e3) return "high";
	if (total >= 32e3) return "moderate";
	return "low";
}
function severityOfRatio(value) {
	if (value >= .75) return "severe";
	if (value >= .5) return "high";
	if (value >= .3) return "moderate";
	return "low";
}
function buildCacheTelemetry(snapshot) {
	const systems = snapshot.systems ?? [];
	const changes = Math.max(0, systems.length - 1);
	const lastChangeSeq = systems.length > 1 ? systems[systems.length - 1]?.seq ?? null : null;
	const fingerprintSource = systems.map((node) => `${node.seq}:${Math.round(node.tokens)}`).join("|") || "empty";
	const fingerprint = createHash("sha1").update(fingerprintSource).digest("hex").slice(0, 16);
	const stabilityScore = round$1(clamp01$1(1 - Math.min(1, changes * .18)), 3);
	const cacheableTokens = nonNegative(snapshot.current.system) + nonNegative(snapshot.current.tools);
	const total = nonNegative(snapshot.current.total);
	const volatileTokens = Math.max(0, total - cacheableTokens);
	let observedCacheReadTokens = 0;
	let observedPromptTokens = 0;
	for (const request of snapshot.requests) {
		observedCacheReadTokens += nonNegative(request.cacheRead);
		observedPromptTokens += nonNegative(request.prompt);
	}
	const observedCacheHitPct = observedPromptTokens > 0 ? round$1(Math.min(100, observedCacheReadTokens / observedPromptTokens * 100), 2) : null;
	return {
		prefixFingerprint: fingerprint,
		prefixStable: changes <= 1,
		prefixChanges: changes,
		lastChangeSeq,
		stabilityScore,
		cacheableTokens,
		volatileTokens,
		estimatedCacheShare: total > 0 ? round$1(cacheableTokens / total, 4) : null,
		observedCacheReadTokens,
		observedPromptTokens,
		observedCacheHitPct
	};
}
function jaccard(a, b) {
	if (a.size === 0 || b.size === 0) return 0;
	let intersection = 0;
	for (const token of a) if (b.has(token)) intersection += 1;
	return intersection / (a.size + b.size - intersection);
}
function bandKeys(tokens) {
	const sorted = [...tokens].sort();
	const bands = [];
	for (let band = 0; band < 4; band++) {
		const slice = sorted.filter((_, index) => index % 4 === band);
		const hash = createHash("sha1").update(slice.join("")).digest("hex").slice(0, 10);
		bands.push(`${band}:${hash}`);
	}
	return bands;
}
function shingleSet(text) {
	const tokens = tokenizeContextText(text).slice(0, 96);
	const shingles = /* @__PURE__ */ new Set();
	if (tokens.length === 1) {
		const single = tokens[0];
		if (single !== void 0) shingles.add(single);
		return shingles;
	}
	for (let i = 0; i + 1 < tokens.length; i++) {
		const left = tokens[i];
		const right = tokens[i + 1];
		if (left !== void 0 && right !== void 0) shingles.add(`${left}\u0002${right}`);
	}
	return shingles;
}
function findDuplicateClusters$1(docs) {
	const eligible = docs.filter((doc) => doc.live && doc.tokens >= 80 && doc.text.length >= 40 && doc.node.cat !== "user" && doc.error === false && doc.node.cat !== "skill");
	const exactGroups = /* @__PURE__ */ new Map();
	const candidates = [];
	for (const doc of eligible) {
		const normalized = doc.text.replace(/\s+/gu, " ").trim().toLowerCase();
		const hash = createHash("sha1").update(normalized).digest("hex");
		const group = exactGroups.get(hash);
		if (group !== void 0) {
			group.push(doc);
			continue;
		}
		exactGroups.set(hash, [doc]);
		candidates.push(doc);
	}
	const clusters = [];
	const assigned = /* @__PURE__ */ new Set();
	for (const group of exactGroups.values()) {
		if (group.length < 2) continue;
		for (const doc of group) assigned.add(doc);
		group.sort((a, b) => b.node.seq - a.node.seq);
		clusters.push({
			docs: group,
			exact: true,
			similarity: 1
		});
	}
	const buckets = /* @__PURE__ */ new Map();
	const tokenSets = /* @__PURE__ */ new Map();
	for (const doc of candidates) {
		if (assigned.has(doc)) continue;
		const tokens = shingleSet(doc.text);
		tokenSets.set(doc, tokens);
		for (const key of bandKeys(tokens)) {
			const bucket = buckets.get(key);
			if (bucket === void 0) buckets.set(key, [doc]);
			else bucket.push(doc);
		}
	}
	const visited = /* @__PURE__ */ new Set();
	for (const doc of candidates) {
		if (assigned.has(doc) || visited.has(doc)) continue;
		const docSet = tokenSets.get(doc);
		if (docSet === void 0) continue;
		const neighbors = /* @__PURE__ */ new Set();
		for (const key of bandKeys(docSet)) for (const other of buckets.get(key) ?? []) if (other !== doc && !assigned.has(other)) neighbors.add(other);
		let cluster = [doc];
		let bestSimilarity = 0;
		for (const other of neighbors) {
			const otherSet = tokenSets.get(other);
			if (otherSet === void 0) continue;
			const sim = jaccard(docSet, otherSet);
			if (sim >= .86) {
				cluster.push(other);
				bestSimilarity = Math.max(bestSimilarity, sim);
			}
		}
		if (cluster.length > 1) {
			cluster = cluster.sort((a, b) => b.node.seq - a.node.seq);
			for (const member of cluster) {
				assigned.add(member);
				visited.add(member);
			}
			clusters.push({
				docs: cluster,
				exact: false,
				similarity: round$1(bestSimilarity, 3)
			});
		}
		visited.add(doc);
	}
	return { clusters };
}
function priorityForSavings(tokens, total) {
	const share = total > 0 ? tokens / total : 0;
	if (share >= .18 || tokens >= 24e3) return "critical";
	if (share >= .1 || tokens >= 8e3) return "high";
	if (share >= .04 || tokens >= 2e3) return "medium";
	return "low";
}
/**
* 估算一段上下文里必须保护、不能做 token 级裁剪的内容量。
* 参考 LLMLingua 系列评测结论：代码、结构化数值和精确命令在 token pruning 下容易退化，
* 因此插件只把它们标记为保护区间，并把压缩收益从这些区间中扣除；不会真正改写会话。
*/
function protectedTokenEstimate(text, tokens) {
	if (text === "" || tokens <= 0) return {
		code: 0,
		command: 0,
		error: 0,
		numeric: 0,
		union: 0
	};
	const collect = (pattern) => {
		const spans = [];
		for (const match of text.matchAll(pattern)) {
			const start = match.index ?? 0;
			const raw = match[0] ?? "";
			if (raw.length > 0) spans.push({
				start,
				end: Math.min(text.length, start + raw.length)
			});
		}
		return spans;
	};
	const codeSpans = [
		...collect(/```[\s\S]*?```/gu),
		...collect(/`[^`\n]+`/gu),
		...collect(/^(?: {4}|\t)\S.*$/gmu)
	];
	const commandSpans = collect(/^(?:\$|>|PS>|[A-Za-z]:\\)\s*\S.*$/gmu);
	const errorSpans = collect(/(?:Error:|TypeError|ReferenceError|SyntaxError|Traceback|Exception|ENOENT|EACCES|TS\d{4}|\bat\s+\S+:\d+(?::\d+)?)[^\n]*/gu);
	const numericSpans = collect(/(?:\b\d+(?:\.\d+)?\b|"[^"\n]{1,40}"\s*:|[A-Za-z0-9_.-]+\s*=\s*[^\s,;]+)/gu);
	const merge = (spans) => {
		if (spans.length === 0) return [];
		const sorted = [...spans].sort((a, b) => a.start - b.start || b.end - a.end);
		const merged = [];
		for (const span of sorted) {
			const last = merged[merged.length - 1];
			if (last !== void 0 && span.start <= last.end) last.end = Math.max(last.end, span.end);
			else merged.push({ ...span });
		}
		return merged;
	};
	const charsOf = (spans) => merge(spans).reduce((sum, span) => sum + (span.end - span.start), 0);
	const totalChars = Math.max(1, text.length);
	const toTokens = (chars) => Math.round(Math.min(1, chars / totalChars) * tokens);
	const numericRaw = toTokens(charsOf(numericSpans));
	const numeric = Math.round(Math.min(numericRaw, tokens * .35));
	const unionSpans = merge([
		...codeSpans,
		...commandSpans,
		...errorSpans,
		...numericSpans
	]);
	return {
		code: toTokens(charsOf(codeSpans)),
		command: toTokens(charsOf(commandSpans)),
		error: toTokens(charsOf(errorSpans)),
		numeric,
		union: Math.min(tokens, toTokens(charsOf(unionSpans)))
	};
}
function buildCompressionPlan(snapshot, docs) {
	const liveDocs = docs.filter((doc) => doc.live);
	const total = nonNegative(snapshot.current.total);
	const opportunities = [];
	const guardTotals = {
		code: 0,
		command: 0,
		error: 0,
		numeric: 0,
		protected: 0
	};
	for (const doc of liveDocs) {
		const estimate = protectedTokenEstimate(doc.text, doc.tokens);
		guardTotals.code += estimate.code;
		guardTotals.command += estimate.command;
		guardTotals.error += estimate.error;
		guardTotals.numeric += estimate.numeric;
		guardTotals.protected += estimate.union;
	}
	const guard = {
		name: "guarded-hybrid",
		autoApplyInHost: false,
		protectedTokens: guardTotals.protected,
		protectionRatio: total > 0 ? clamp01$1(guardTotals.protected / total) : 0,
		codeProtectedTokens: guardTotals.code,
		commandProtectedTokens: guardTotals.command,
		errorProtectedTokens: guardTotals.error,
		numericProtectedTokens: guardTotals.numeric,
		strategies: [
			"dedupe-safe",
			"protect-code",
			"protect-commands-and-errors",
			"selective-prune"
		]
	};
	const clustered = /* @__PURE__ */ new Set();
	const { clusters } = findDuplicateClusters$1(liveDocs);
	for (const cluster of clusters) {
		const keep = cluster.docs[0];
		if (keep === void 0) continue;
		const duplicates = cluster.docs.slice(1);
		const savings = duplicates.reduce((sum, doc) => sum + doc.tokens, 0);
		if (savings <= 0) continue;
		for (const doc of cluster.docs) clustered.add(doc.node.seq);
		const duplicateSeqs = duplicates.map((doc) => doc.node.seq);
		opportunities.push({
			id: `dedupe-${keep.node.seq}`,
			strategy: "compress",
			action: "dedupe_repeated_context",
			title: `去除 ${duplicates.length} 条重复上下文`,
			detail: `序列 ${duplicateSeqs.join(", ")} 与序列 ${keep.node.seq} 内容${cluster.exact ? "完全一致" : "高度相似"}，可保留最新项并裁剪旧副本。`,
			estimatedSavingsTokens: savings,
			confidence: cluster.exact ? .98 : round$1(.72 + cluster.similarity * .15, 2),
			priority: priorityForSavings(savings, total),
			nodeSeqs: duplicateSeqs
		});
	}
	const oldTools = liveDocs.filter((doc) => doc.node.cat === "tool" && doc.node.err !== true && !clustered.has(doc.node.seq)).sort((a, b) => b.node.seq - a.node.seq).slice(RECENT_TOOL_KEEP);
	const oldToolTokens = oldTools.reduce((sum, doc) => sum + doc.tokens, 0);
	const oldToolSavings = oldTools.reduce((sum, doc) => {
		const estimate = protectedTokenEstimate(doc.text, doc.tokens);
		const protectedTokens = Math.max(estimate.union, estimate.error);
		return sum + Math.max(0, doc.tokens - protectedTokens) * TOOL_PRUNE_RATIO;
	}, 0);
	if (oldToolTokens > 0 && oldToolSavings > 0) {
		const savings = Math.round(oldToolSavings);
		const protectedShare = oldToolTokens > 0 ? 1 - oldToolSavings / (oldToolTokens * TOOL_PRUNE_RATIO) : 0;
		opportunities.push({
			id: "prune-old-tool-results",
			strategy: "compress",
			action: "prune_stale_tool_results",
			title: "裁剪较早的工具输出（保护代码与命令）",
			detail: `保留最近 ${RECENT_TOOL_KEEP} 条工具结果，较早的 ${oldTools.length} 条共占 ${oldToolTokens} tokens；扣除约 ${Math.round(protectedShare * 100)}% 的代码/命令/错误栈保护区间后，可交给原生工具结果裁剪器选择性压缩。`,
			estimatedSavingsTokens: savings,
			confidence: .78,
			priority: priorityForSavings(savings, total),
			nodeSeqs: oldTools.slice(0, 64).map((doc) => doc.node.seq)
		});
	}
	const largeInject = liveDocs.filter((doc) => doc.node.cat === "inject" && !clustered.has(doc.node.seq) && doc.tokens >= 1600).sort((a, b) => b.tokens - a.tokens).slice(0, 3);
	for (const doc of largeInject) {
		const estimate = protectedTokenEstimate(doc.text, doc.tokens);
		const unprotectedRatio = doc.tokens > 0 ? Math.max(0, doc.tokens - estimate.union) / doc.tokens : 0;
		const savings = Math.round(doc.tokens * unprotectedRatio * .4);
		if (savings < 60) continue;
		opportunities.push({
			id: `summarize-inject-${doc.node.seq}`,
			strategy: "compress",
			action: "summarize_large_injection",
			title: "压缩大段注入上下文（保留代码与精确参数）",
			detail: `序列 ${doc.node.seq} 的注入内容约 ${doc.tokens} tokens，其中约 ${estimate.union} tokens 属于代码/命令/结构化数值保护区间；仅对非保护叙述部分保留结论与约束、将细节外置。`,
			estimatedSavingsTokens: savings,
			confidence: .62,
			priority: priorityForSavings(savings, total),
			nodeSeqs: [doc.node.seq]
		});
	}
	const olderReasoning = liveDocs.filter((doc) => doc.node.cat === "assistant" && (doc.node.reasoning ?? 0) > 0).sort((a, b) => b.node.seq - a.node.seq).slice(4).reduce((sum, doc) => sum + (doc.node.reasoning ?? 0), 0);
	if (olderReasoning >= 600 && total > 0 && olderReasoning / total >= .08) {
		const savings = Math.round(olderReasoning * .75);
		opportunities.push({
			id: "distill-old-reasoning",
			strategy: "compress",
			action: "distill_reasoning_traces",
			title: "蒸馏较早的推理轨迹",
			detail: `较早的助手推理约 ${olderReasoning} tokens，可在后续轮次由原生压缩保留结论并移除中间推理。`,
			estimatedSavingsTokens: savings,
			confidence: .6,
			priority: priorityForSavings(savings, total)
		});
	}
	opportunities.sort((a, b) => {
		const order = {
			critical: 3,
			high: 2,
			medium: 1,
			low: 0
		};
		return order[b.priority] - order[a.priority] || b.estimatedSavingsTokens - a.estimatedSavingsTokens;
	});
	const totalReclaimableTokens = opportunities.reduce((sum, item) => sum + item.estimatedSavingsTokens, 0);
	const projectedTokensAfter = Math.max(0, total - totalReclaimableTokens);
	const windowSize = nonNegative(snapshot.contextWindow);
	const projectedUtilizationPct = windowSize > 0 ? round$1(projectedTokensAfter / windowSize * 100, 2) : null;
	const redundancyRatio = total > 0 ? clamp01$1(totalReclaimableTokens / total) : 0;
	const liveToolErrors = liveDocs.filter((doc) => doc.node.cat === "tool" && doc.node.err === true).length;
	return {
		plan: {
			totalReclaimableTokens,
			projectedTokensAfter,
			projectedUtilizationPct,
			opportunities,
			guard
		},
		riskSignals: { redundancyRatio },
		liveToolErrors
	};
}
function buildQuality(snapshot, options) {
	const { windowSize, total, redundancyRatio, density, cacheStability, unsummarizedTokens, liveToolErrors } = options;
	const utilization = windowSize > 0 ? total / windowSize : 0;
	let rotRisk = 0;
	if (windowSize > 0) rotRisk += clamp01$1(1 / (1 + Math.exp(-(utilization - .72) / .11))) * 62;
	else rotRisk += total >= 96e3 ? 52 : total >= 32e3 ? 30 : 12;
	rotRisk += redundancyRatio * 18;
	const toolShare = total > 0 ? nonNegative(snapshot.current.tool) / total : 0;
	if (toolShare > .45) rotRisk += Math.min(12, (toolShare - .45) / .55 * 12);
	const unsummarizedShare = total > 0 ? unsummarizedTokens / total : 0;
	if (unsummarizedShare > .7) rotRisk += Math.min(10, (unsummarizedShare - .7) / .3 * 10);
	if (liveToolErrors >= 2) rotRisk += 5;
	if (snapshot.counts && snapshot.counts.compactions === 0 && total > 24e3) rotRisk += 3;
	rotRisk = Math.max(0, Math.min(100, Math.round(rotRisk)));
	const signals = [];
	if (utilization > 0) signals.push({
		id: "context-utilization",
		label: "上下文占用率",
		severity: severityOfRatio(utilization),
		value: round$1(utilization, 3),
		detail: `当前占用约 ${pct(total, windowSize)}% 的模型上下文窗口。`
	});
	signals.push({
		id: "redundancy",
		label: "可回收冗余",
		severity: severityOfRatio(redundancyRatio),
		value: round$1(redundancyRatio, 3),
		detail: `约 ${Math.round(redundancyRatio * 100)}% 的上下文被识别为可裁剪重复或陈旧工具输出。`
	});
	if (toolShare > 0) signals.push({
		id: "tool-ratio",
		label: "工具输出占比",
		severity: severityOfRatio(toolShare),
		value: round$1(toolShare, 3),
		detail: `工具结果占当前上下文的 ${Math.round(toolShare * 100)}%。`
	});
	signals.push({
		id: "prefix-stability",
		label: "提示词前缀稳定性",
		severity: cacheStability >= .8 ? "low" : cacheStability >= .5 ? "moderate" : "high",
		value: round$1(cacheStability, 3),
		detail: `系统提示词共发生 ${snapshot.systems ? Math.max(0, snapshot.systems.length - 1) : 0} 次变更，前缀稳定性评分 ${Math.round(cacheStability * 100)}%。`
	});
	signals.push({
		id: "unsummarized",
		label: "未摘要上下文",
		severity: severityOfRatio(unsummarizedShare),
		value: round$1(unsummarizedShare, 3),
		detail: options.latestCompactionSeq === null ? `尚未发生压缩，当前约 ${unsummarizedTokens} tokens 未进入摘要。` : `上次压缩（seq ${options.latestCompactionSeq}）之后新增约 ${unsummarizedTokens} tokens。`
	});
	let score = 100 - rotRisk * .62 - redundancyRatio * 100 * .18 - (1 - density) * 100 * .08 + (cacheStability >= .8 ? 3 : 0);
	score = Math.max(0, Math.min(100, Math.round(score)));
	return {
		score,
		grade: score >= 85 ? "excellent" : score >= 70 ? "good" : score >= 50 ? "fair" : "poor",
		rotRisk,
		density: round$1(density, 3),
		redundancyRatio: round$1(redundancyRatio, 3),
		unsummarizedTokens: Math.round(unsummarizedTokens),
		signals
	};
}
function buildRecommendations(snapshot, quality, plan, cache, memory, pressure) {
	const recommendations = [];
	const total = nonNegative(snapshot.current.total);
	const safeLimit = snapshot.contextWindow && snapshot.maxOutputTokens ? Math.max(0, snapshot.contextWindow - snapshot.maxOutputTokens) : nonNegative(snapshot.contextWindow) > 0 ? Math.round(nonNegative(snapshot.contextWindow) * .92) : null;
	snapshot.contextWindow;
	const overLimit = safeLimit !== null && total > safeLimit;
	const savingsFloor = plan.totalReclaimableTokens;
	if (overLimit || pressure === "critical" || pressure === "high") {
		const savings = Math.max(savingsFloor, safeLimit !== null ? Math.max(0, total - safeLimit) : 0);
		recommendations.push({
			id: "native-compaction",
			strategy: "compress",
			priority: pressure === "critical" || overLimit ? "critical" : "high",
			title: "交由 DSH 原生压缩收敛上下文",
			detail: "仅在外部建议中提示；本插件只读、不自动修改会话，也不覆盖官方或第三方上下文插件的压缩流程。",
			estimatedSavingsTokens: savings,
			confidence: .72,
			externalOnly: true
		});
	}
	if (quality.unsummarizedTokens > Math.max(12e3, total * .6) && snapshot.counts?.compactions === 0) recommendations.push({
		id: "first-compaction",
		strategy: "compress",
		priority: "high",
		title: "在长会话中建立首个摘要检查点",
		detail: `当前已有 ${quality.unsummarizedTokens} tokens 未摘要，建议按原生策略在下一轮前生成摘要，保留目标、约束和未决事项。`,
		estimatedSavingsTokens: Math.round(quality.unsummarizedTokens * .35),
		confidence: .68,
		externalOnly: true
	});
	if (!cache.prefixStable) recommendations.push({
		id: "stabilize-prefix",
		strategy: "write",
		priority: cache.stabilityScore < .5 ? "high" : "medium",
		title: "稳定系统提示词与工具前缀",
		detail: `检测到 ${cache.prefixChanges} 次前缀变更，易降低提供商 KV/前缀缓存命中率。将动态内容后置、固定系统段可提升复用。`,
		estimatedSavingsTokens: 0,
		confidence: .74,
		externalOnly: true
	});
	if (plan.opportunities.some((item) => item.action === "dedupe_repeated_context")) {
		const dedupe = plan.opportunities.find((item) => item.action === "dedupe_repeated_context");
		if (dedupe !== void 0) recommendations.push({
			id: "dedupe-context",
			strategy: "compress",
			priority: dedupe.priority,
			title: "去除重复注入与重复工具输出",
			detail: dedupe.detail,
			estimatedSavingsTokens: dedupe.estimatedSavingsTokens,
			confidence: dedupe.confidence,
			externalOnly: true
		});
	}
	if (plan.opportunities.some((item) => item.action === "prune_stale_tool_results")) {
		const prune = plan.opportunities.find((item) => item.action === "prune_stale_tool_results");
		if (prune !== void 0) recommendations.push({
			id: "prune-tools",
			strategy: "select",
			priority: prune.priority,
			title: "选择性保留最近工具结果",
			detail: prune.detail,
			estimatedSavingsTokens: prune.estimatedSavingsTokens,
			confidence: prune.confidence,
			externalOnly: true
		});
	}
	if (quality.density < .45 && total > 8e3) recommendations.push({
		id: "raise-density",
		strategy: "select",
		priority: "medium",
		title: "提高上下文信息密度",
		detail: `有效信号占比约 ${Math.round(quality.density * 100)}%，可通过裁剪原始输出、保留结论与文件指针提高信噪比。`,
		estimatedSavingsTokens: Math.round(total * .12),
		confidence: .58,
		externalOnly: true
	});
	if (memory.tiers.archival.tokens > 8e3) recommendations.push({
		id: "externalize-archive",
		strategy: "write",
		priority: "low",
		title: "把归档层记忆外置到会话记录",
		detail: "将低分历史工具输出与旧推理保留为外部检索片段，只在需要时按需取回（just-in-time retrieval），避免重新占满工作区。",
		estimatedSavingsTokens: 0,
		confidence: .6,
		externalOnly: true
	});
	if (memory.ledger.openErrors.length > 0) recommendations.push({
		id: "resolve-open-errors",
		strategy: "isolate",
		priority: memory.ledger.openErrors.length >= 3 ? "high" : "medium",
		title: "隔离未解决错误并交给子代理排查",
		detail: `发现 ${memory.ledger.openErrors.length} 条疑似未解决错误输出，建议用独立子代理验证根因，只把结论回填主上下文。`,
		estimatedSavingsTokens: Math.round(memory.ledger.openErrors.reduce((sum, item) => sum + item.tokens, 0) * .6),
		confidence: .55,
		externalOnly: true
	});
	if (plan.guard !== void 0 && plan.guard.protectedTokens > 0) recommendations.push({
		id: "guarded-compression",
		strategy: "compress",
		priority: plan.guard.protectionRatio >= .25 ? "high" : "medium",
		title: "采用保护式混合压缩",
		detail: `约 ${plan.guard.protectedTokens} tokens 属于代码、命令、错误栈与精确参数（占 ${Math.round(plan.guard.protectionRatio * 100)}%），压缩时保留这些原文，仅裁剪重复项与低价值叙述；本插件不会自动修改会话。`,
		estimatedSavingsTokens: 0,
		confidence: .8,
		externalOnly: true
	});
	const order = {
		critical: 3,
		high: 2,
		medium: 1,
		low: 0
	};
	recommendations.sort((a, b) => order[b.priority] - order[a.priority] || b.estimatedSavingsTokens - a.estimatedSavingsTokens);
	const seen = /* @__PURE__ */ new Set();
	return recommendations.filter((item) => {
		if (seen.has(item.id)) return false;
		seen.add(item.id);
		return true;
	}).slice(0, 8);
}
function buildContextIntelligence(snapshot, options = {}) {
	const now = options.now ?? Date.now();
	const current = snapshot.current;
	const total = nonNegative(current.total);
	const contextWindow = nonNegative(snapshot.contextWindow) || null;
	const outputReserve = (nonNegative(snapshot.maxOutputTokens) || null) ?? (contextWindow !== null ? Math.min(32768, Math.max(1024, Math.round(contextWindow * .08))) : null);
	const safeInputLimit = contextWindow !== null && outputReserve !== null ? Math.max(0, contextWindow - outputReserve) : null;
	const headroom = safeInputLimit !== null ? Math.max(0, safeInputLimit - total) : null;
	const utilization = contextWindow !== null ? total / contextWindow : null;
	const fixedPrefix = nonNegative(current.system) + nonNegative(current.tools);
	const dynamic = Math.max(0, total - fixedPrefix);
	const pressure = pressureLevel(utilization, total);
	const cache = buildCacheTelemetry(snapshot);
	const liveSource = lookback(snapshot.nodes ?? [], MAX_LIVE_DOCS);
	const archiveSource = lookback(snapshot.archive ?? [], MAX_ARCHIVE_DOCS);
	const selectedSources = [...liveSource.map((node) => ({
		node,
		live: true
	})), ...archiveSource.map((node) => ({
		node,
		live: false
	}))];
	const totalNodes = (snapshot.nodes?.length ?? 0) + (snapshot.archive?.length ?? 0);
	const truncated = totalNodes > selectedSources.length;
	const queryText = options.query?.trim() || snapshot.lastUser?.trim() || [...liveSource].reverse().find((node) => node.cat === "user")?.text?.trim() || "";
	const queryTokens = tokenizeContextText(queryText);
	const maxSeq = selectedSources.reduce((max, item) => Math.max(max, item.node.seq), 0);
	const docs = selectedSources.map(({ node, live }) => {
		const text = nodeText(node);
		const tokens = nonNegative(node.tokens);
		const importance = importanceOf(node, text);
		const kind = memoryKindOf(node);
		const pinned = isPinned(node);
		const error = node.err === true || ERROR_RE$1.test(text);
		let recencyValue = Math.exp(-Math.max(0, maxSeq - node.seq) / TAU_SEQS);
		if (!live) recencyValue *= .35;
		const wordTokens = tokenizeContextText(text);
		return {
			node,
			live,
			text,
			preview: clip$2(text, 160),
			tokens,
			kind,
			importance: importance.value,
			importanceReasons: importance.reasons,
			pinned,
			error,
			recency: round$1(clamp01$1(recencyValue), 4),
			relevance: .5,
			pin: pinned ? 1 : 0,
			score: 0,
			tier: "archival",
			tf: termFrequency(wordTokens),
			length: wordTokens.length
		};
	});
	if (queryTokens.length > 0 && docs.length > 0) {
		const df = /* @__PURE__ */ new Map();
		let totalLength = 0;
		for (const doc of docs) {
			totalLength += doc.length;
			for (const token of doc.tf.keys()) df.set(token, (df.get(token) ?? 0) + 1);
		}
		const avgLength = totalLength / docs.length || 1;
		const N = docs.length;
		const uniqueQuery = [...new Set(queryTokens)];
		for (const doc of docs) {
			let sum = 0;
			for (const term of uniqueQuery) {
				const tfValue = doc.tf.get(term) ?? 0;
				if (tfValue === 0) continue;
				const docFreq = df.get(term) ?? 0;
				const idf = Math.log(1 + (N - docFreq + .5) / (docFreq + .5));
				sum += idf * (tfValue * 2.2 / (tfValue + 1.2 * (.25 + .75 * (doc.length / avgLength))));
			}
			doc.relevance = round$1(clamp01$1(1 - Math.exp(-Math.max(0, sum) / 2.5)), 4);
		}
	}
	const liveSeqsDesc = [...new Set(liveSource.map((node) => node.seq))].sort((a, b) => b - a);
	const recentCutoff = liveSeqsDesc[Math.min(11, Math.max(0, liveSeqsDesc.length - 1))] ?? maxSeq;
	for (const doc of docs) {
		doc.score = round$1(clamp01$1(MEMORY_WEIGHTS.recency * doc.recency + MEMORY_WEIGHTS.importance * doc.importance + MEMORY_WEIGHTS.relevance * doc.relevance + MEMORY_WEIGHTS.pin * doc.pin), 4);
		if (doc.live) doc.tier = doc.score >= .45 || doc.node.seq >= recentCutoff ? "working" : "recall";
		else doc.tier = doc.pinned || doc.score >= .4 ? "recall" : "archival";
	}
	const tiers = {
		working: {
			items: 0,
			tokens: 0,
			budgetPct: TIER_BUDGETS.working
		},
		recall: {
			items: 0,
			tokens: 0,
			budgetPct: TIER_BUDGETS.recall
		},
		archival: {
			items: 0,
			tokens: 0,
			budgetPct: TIER_BUDGETS.archival
		}
	};
	for (const doc of docs) {
		const tier = tiers[doc.tier];
		tier.items += 1;
		tier.tokens += doc.tokens;
	}
	const maxItemsRequested = typeof options.maxItems === "number" && Number.isFinite(options.maxItems) ? Math.max(1, Math.min(64, Math.floor(options.maxItems))) : 24;
	const items = [...docs].sort((a, b) => b.score - a.score || b.node.seq - a.node.seq).slice(0, maxItemsRequested).map((doc) => ({
		id: `${doc.live ? "live" : "archive"}-${doc.node.seq}`,
		seq: doc.node.seq,
		...doc.node.time !== void 0 ? { time: doc.node.time } : {},
		category: doc.node.cat,
		kind: doc.kind,
		tier: doc.tier,
		tokens: doc.tokens,
		score: doc.score,
		components: {
			recency: doc.recency,
			importance: doc.importance,
			relevance: doc.relevance,
			pin: doc.pin
		},
		importanceReasons: doc.importanceReasons,
		pinned: doc.pinned,
		live: doc.live,
		preview: doc.preview,
		...doc.node.tool !== void 0 ? { tool: doc.node.tool } : {},
		...doc.node.skill !== void 0 ? { skill: doc.node.skill } : {},
		...doc.node.err === true ? { error: true } : {}
	}));
	const ledger = buildMemoryLedger(snapshot, docs);
	const memory = {
		policy: {
			name: "tiered-attention",
			tauSeqs: TAU_SEQS,
			weights: MEMORY_WEIGHTS
		},
		query: queryText === "" ? null : clip$2(queryText, 120),
		tiers,
		items,
		itemsTotal: docs.length,
		truncated,
		ledger
	};
	const { plan, riskSignals, liveToolErrors } = buildCompressionPlan(snapshot, docs);
	const signalTokens = nonNegative(current.user) + nonNegative(current.assistantAnswerTokens ?? Math.round(nonNegative(current.assistant) * .6)) + nonNegative(current.inject) * .6 + nonNegative(current.skill) * .8;
	const density = total > 0 ? clamp01$1(signalTokens / total) : 0;
	const compactions = (snapshot.events ?? []).filter((event) => event.kind === "compaction");
	const latestCompactionSeq = compactions.length > 0 ? compactions[compactions.length - 1]?.seq ?? null : null;
	let unsummarizedTokens = 0;
	for (const doc of docs) {
		if (!doc.live) continue;
		if (latestCompactionSeq === null || doc.node.seq > latestCompactionSeq) unsummarizedTokens += doc.tokens;
	}
	const quality = buildQuality(snapshot, {
		windowSize: contextWindow ?? 0,
		total,
		redundancyRatio: riskSignals.redundancyRatio,
		density,
		cacheStability: cache.stabilityScore,
		unsummarizedTokens,
		liveToolErrors,
		latestCompactionSeq
	});
	const recommendations = buildRecommendations(snapshot, quality, plan, cache, memory, pressure);
	return {
		schemaVersion: 1,
		generatedAt: now,
		engine: {
			name: "metasteer-context-intel",
			version: CONTEXT_INTELLIGENCE_ENGINE_VERSION,
			scope: "external-only",
			readOnly: true,
			promptInjection: false
		},
		...snapshot.model !== void 0 ? { model: snapshot.model } : {},
		...snapshot.provider !== void 0 ? { provider: snapshot.provider } : {},
		stats: {
			tokens: {
				total,
				contextWindow,
				outputReserve,
				safeInputLimit,
				headroom,
				utilizationPct: utilization !== null ? round$1(utilization * 100, 2) : null,
				fixedPrefixPct: total > 0 ? pct(fixedPrefix, total) : null,
				dynamicPct: total > 0 ? pct(dynamic, total) : null
			},
			pressure,
			counts: {
				turns: snapshot.counts?.turns ?? 0,
				steps: snapshot.counts?.steps ?? snapshot.requests.length,
				injects: snapshot.counts?.injects ?? 0,
				compactions: snapshot.counts?.compactions ?? 0,
				prunes: snapshot.counts?.prunes ?? 0,
				skills: snapshot.counts?.skills ?? 0,
				nodes: snapshot.nodes?.length ?? 0,
				archiveNodes: snapshot.archive?.length ?? 0,
				droppedNodes: snapshot.droppedNodes ?? 0,
				requests: snapshot.requests.length,
				toolCalls: snapshot.toolCalls ?? 0,
				images: snapshot.images ?? 0
			},
			composition: buildComposition(snapshot)
		},
		cache,
		quality,
		memory,
		compression: plan,
		recommendations,
		isolation: {
			externalOnly: true,
			dshUi: false,
			promptInjection: false,
			projectionNamespace: "metasteerContext",
			routeNamespace: "/api/metasteer-context",
			conflictsWithOfficialContext: false
		},
		...Array.isArray(snapshot.events) && snapshot.events.length > 0 ? { events: snapshot.events.slice(-8) } : {},
		...truncated ? { truncatedNodes: totalNodes - selectedSources.length } : {}
	};
}
//#endregion
//#region src/integrations/metasteer-context/host/intelligenceRoute.ts
const CONTEXT_INTELLIGENCE_ROUTE = "/api/metasteer-context/intelligence";
const MAX_CACHE_ENTRIES_PER_STATE = 8;
function reply$2(value) {
	return Response.json(value, { headers: { "cache-control": "no-store" } });
}
function failure$2(code, message) {
	return reply$2({
		ok: false,
		error: {
			code,
			message
		}
	});
}
function cacheKeyOf(query, maxItems) {
	return `${query ?? ""}\u0000${maxItems ?? ""}`;
}
function watchIntelligenceChannel(ctx, bounds, shadow, store) {
	const cache = /* @__PURE__ */ new WeakMap();
	const attachMemoryBank = async (value, sessionId) => {
		if (store === void 0) return value;
		try {
			return {
				...value,
				memoryBank: await store.statusOf(sessionId)
			};
		} catch {
			return value;
		}
	};
	ctx.inject(["connection", "sessions"], (c) => {
		const handler = async (request) => {
			let body;
			try {
				body = await request.json();
			} catch {
				return failure$2("metasteer-context/bad-request", "body is not JSON");
			}
			const record = body !== null && typeof body === "object" ? body : {};
			const sessionId = record.sessionId;
			if (typeof sessionId !== "string" || sessionId === "") return failure$2("metasteer-context/bad-request", "missing sessionId");
			const query = typeof record.query === "string" ? record.query : void 0;
			const maxItems = typeof record.maxItems === "number" && Number.isFinite(record.maxItems) ? Math.floor(record.maxItems) : void 0;
			try {
				const state = await shadow.stateOf(sessionId);
				if (state === null) return reply$2({
					ok: true,
					value: null
				});
				const rev = state.detailRev ?? 0;
				const key = cacheKeyOf(query, maxItems);
				const entries = cache.get(state) ?? [];
				const hit = entries.find((entry) => entry.rev === rev && entry.key === key);
				if (hit !== void 0) {
					const cached = {
						...hit.value,
						generatedAt: Date.now()
					};
					return reply$2({
						ok: true,
						value: await attachMemoryBank(cached, sessionId)
					});
				}
				const value = buildContextIntelligence(buildTimelineView(state, bounds), {
					...query !== void 0 ? { query } : {},
					...maxItems !== void 0 ? { maxItems } : {}
				});
				entries.unshift({
					rev,
					key,
					value
				});
				if (entries.length > MAX_CACHE_ENTRIES_PER_STATE) entries.length = MAX_CACHE_ENTRIES_PER_STATE;
				cache.set(state, entries);
				return reply$2({
					ok: true,
					value: await attachMemoryBank(value, sessionId)
				});
			} catch (err) {
				return failure$2("gateway/internal", err instanceof Error ? err.message : String(err));
			}
		};
		registerPostRoute(c, c.get("connection"), CONTEXT_INTELLIGENCE_ROUTE, handler, "metasteer-context: intelligence route");
	});
}
//#endregion
//#region src/integrations/metasteer-context/shared/memory.ts
const MEMORY_BANK_ENGINE_VERSION = "1.0.0";
const DEFAULT_MEMORY_POLICY = {
	capacity: 1500,
	decayEtaHours: 168,
	decayKappa: 1.25,
	freshnessThreshold: .16,
	expireThreshold: .06,
	maxLinksPerNote: 12,
	maxContentChars: 8e3,
	autoCompactRatio: .8,
	autoCompactMinNotes: 48,
	maintenanceIntervalMs: 6e5
};
//#endregion
//#region src/integrations/metasteer-context/host/memory.ts
const RRF_K = 60;
const EMBED_DIMS = 64;
const MAX_EPISODES = 200;
const MAX_EVIDENCE_PER_NOTE = 24;
const MAX_LINKS_PER_NOTE = 12;
const MAX_QUERY_ITEMS = 64;
const DEFAULT_TOKEN_BUDGET = 1200;
const MAX_TOKEN_BUDGET = 8e3;
const MAX_CANDIDATES_PER_INGEST = 28;
const MAX_EMBED_CACHE = 4096;
const MS_HOUR = 36e5;
const SUPERSEDE_RE = /(?:改为|改用|改为使用|不再|停止使用|替换为|替换掉|取消|弃用|作废|撤销|instead of|no longer|replaced by|switch(?:ed|ing)? to|stopped using|deprecated|revoked|superseded by|abandoned)/iu;
const CONTRADICT_RE = /\b(not|never|no longer|without|stop|avoid|reject|deny)\b|不|别|禁止|取消|停止/iu;
const DECISION_RE = /\b(decided|decision|choose|chosen|adopted?|will use|root cause|fixed|solution|final|resolved)\b|决定|结论|采用|根因|修复|方案|最终|解决/iu;
const CONSTRAINT_RE = /\b(must|never|must not|required|constraint|acceptance|do not|without|keep)\b|必须|严禁|禁止|约束|验收|不能|务必|保持/iu;
const QUESTION_RE = /\b(todo|unresolved|open question|pending|tbd)\b|[?？]|待确认|未解决|待办|待定/iu;
const ERROR_RE = /\b(error|failed|failure|exception|traceback|timeout|denied|refused)\b|报错|失败|异常|超时|拒绝/iu;
const PREFERENCE_RE = /\b(prefer|prefers|preference|like|likes|dislike|always want|remember that)\b|偏好|喜欢|习惯|记住|以后都/iu;
const DEFAULT_REFLECT_PROFILE = {
	skepticism: 3,
	literalism: 3,
	empathy: 3,
	biasStrength: .5
};
function clamp(value, min, max) {
	return Math.max(min, Math.min(max, value));
}
function clamp01(value) {
	return clamp(value, 0, 1);
}
function round(value, digits = 4) {
	const factor = 10 ** digits;
	return Math.round(value * factor) / factor;
}
function sha1(value) {
	return createHash("sha1").update(value).digest("hex");
}
function normalizeSpace(text) {
	return text.replace(/\s+/gu, " ").trim();
}
function clip$1(text, max) {
	const clean = normalizeSpace(text);
	if (clean.length <= max) return clean;
	return clean.slice(0, Math.max(0, max - 1)).trimEnd() + "…";
}
/** 轻量 token 估算：CJK 字符近似 1 token，拉丁文本近似 4 字符 1 token。 */
function estimateMemoryTokens(text) {
	if (text === "") return 0;
	const cjk = (text.match(/[\u3400-\u9fff]/gu) ?? []).length;
	const rest = text.replace(/[\u3400-\u9fff]/gu, "");
	const latin = (rest.match(/[A-Za-z]+/gu) ?? []).reduce((sum, word) => sum + Math.max(1, Math.ceil(word.length / 4)), 0);
	const numbers = (rest.match(/\d+/gu) ?? []).reduce((sum, word) => sum + Math.max(1, Math.ceil(word.length / 3)), 0);
	const punctuation = Math.ceil(rest.replace(/[A-Za-z0-9\s]+/gu, "").length / 4);
	return Math.max(1, cjk + latin + numbers + punctuation);
}
/** 按会话 id 生成稳定的记忆库 id 与不可逆会话哈希，避免在记忆中暴露原始会话 id。 */
function memoryBankIdForSession(sessionId) {
	const sessionHash = sha1(`metasteer-memory-bank\u0000${sessionId}`);
	return {
		bankId: `mb_${sessionHash.slice(0, 16)}`,
		sessionHash
	};
}
/** 敏感信息脱敏（Memory Defense）：密钥、令牌、密码、私钥块与常见凭证模式。 */
function redactMemorySensitive(text) {
	let redacted = false;
	const replace = (pattern, replacement) => {
		text = text.replace(pattern, (...args) => {
			const match = String(args[0] ?? "");
			if (match === replacement) return match;
			redacted = true;
			return replacement;
		});
	};
	replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/gu, "[REDACTED:private_key]");
	replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{12,}\b/gu, "[REDACTED:api_key]");
	replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/gu, "[REDACTED:github_token]");
	replace(/\bglpat-[A-Za-z0-9_.-]{12,}\b/gu, "[REDACTED:gitlab_token]");
	replace(/\bAKIA[0-9A-Z]{16}\b/gu, "[REDACTED:aws_key]");
	replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/giu, "[REDACTED:auth_header]");
	replace(/\b(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key)\s*[:=]\s*[^\s,;]{4,}/giu, "[REDACTED:secret]");
	replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/gu, "[REDACTED:jwt]");
	return {
		text,
		redacted
	};
}
function normalizeForFingerprint(text) {
	return text.normalize("NFKC").toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}
function parseKeyValue(content) {
	const match = content.trim().match(/^([A-Za-z0-9_.\-\u4e00-\u9fff ]{1,32})\s*[:=：]\s*(.{1,400})$/u);
	if (match === null) return void 0;
	const key = match[1]?.trim().toLowerCase().replace(/\s+/gu, "_") ?? "";
	const value = match[2]?.trim() ?? "";
	if (key === "" || value === "") return void 0;
	return {
		key,
		value
	};
}
/** 生成 64 维 signed feature hashing 向量，用于离线语义相似度与近似去重。 */
function embedText(text) {
	const tokens = tokenizeContextText(text);
	const vector = new Float64Array(EMBED_DIMS);
	const add = (feature, weight) => {
		const digest = createHash("sha1").update(feature).digest();
		const index = digest[0] % EMBED_DIMS;
		const sign = (digest[1] & 1) === 0 ? 1 : -1;
		vector[index] += sign * weight;
	};
	const tf = /* @__PURE__ */ new Map();
	for (const token of tokens) tf.set(token, (tf.get(token) ?? 0) + 1);
	for (const [token, count] of tf) add(token, 1 + Math.log(count));
	const cjk = text.match(/[\u3400-\u9fff]+/gu) ?? [];
	for (const run of cjk) {
		const chars = [...run];
		for (let i = 0; i + 1 < chars.length; i++) add(`bg:${chars[i]}${chars[i + 1]}`, .6);
	}
	let norm = 0;
	for (let i = 0; i < vector.length; i++) norm += vector[i] * vector[i];
	norm = Math.sqrt(norm);
	if (norm > 0) for (let i = 0; i < vector.length; i++) vector[i] = vector[i] / norm;
	return vector;
}
function cosine(a, b) {
	let sum = 0;
	for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
	return clamp(sum, -1, 1);
}
const embeddingCache = /* @__PURE__ */ new Map();
function embeddingForNote(note) {
	const key = `${note.id}:${note.updatedAt}:${note.content.length}`;
	const hit = embeddingCache.get(key);
	if (hit !== void 0) return hit;
	const vector = embedText(`${note.content}\n${note.summary}\n${note.keywords.join(" ")}\n${note.context}`);
	if (embeddingCache.size >= MAX_EMBED_CACHE) {
		const oldest = embeddingCache.keys().next().value;
		if (oldest !== void 0) embeddingCache.delete(oldest);
	}
	embeddingCache.set(key, vector);
	return vector;
}
/** Weibull 记忆新鲜度：w(Δτ)=exp(-(Δτ/η)^κ)；高频使用会减缓衰减。 */
function memoryFreshness(note, now, policy) {
	if (note.pinned) return 1;
	const reference = Math.max(note.lastAccessedAt, note.mentionedAt, note.createdAt);
	const effective = Math.max(0, now - reference) / MS_HOUR / (1 + Math.min(2.5, Math.log1p(note.accessCount) * .35));
	const eta = Math.max(1, policy.decayEtaHours);
	const kappa = Math.max(.5, policy.decayKappa);
	const value = Math.exp(-Math.pow(effective / eta, kappa));
	if (note.invalidAt !== void 0 || note.supersededBy.length > 0) return clamp(value * .45, 0, 1);
	if (note.lifecycle === "archived") return clamp(value * .7, 0, 1);
	if (note.lifecycle === "expired") return 0;
	return clamp(value, 0, 1);
}
function importanceForKind(kind) {
	switch (kind) {
		case "constraint": return .9;
		case "goal": return .86;
		case "decision": return .82;
		case "error": return .74;
		case "artifact": return .62;
		case "preference": return .68;
		case "summary": return .58;
		case "question": return .56;
		case "task": return .6;
		case "event": return .52;
		default: return .55;
	}
}
function networkForKind(kind) {
	switch (kind) {
		case "event":
		case "goal":
		case "task": return "experience";
		case "summary": return "observation";
		default: return "world";
	}
}
function extractEntities(text) {
	const entities = /* @__PURE__ */ new Set();
	const add = (raw) => {
		if (raw === void 0) return;
		const clean = raw.trim().replace(/^[`"'“”‘’]+|[`"'“”‘’]+$/gu, "").toLowerCase();
		if (clean.length < 2 || clean.length > 64) return;
		entities.add(clean);
	};
	for (const match of text.matchAll(/`([^`\n]{1,40})`/gu)) add(match[1]);
	for (const match of text.matchAll(/(?:[A-Za-z]:)?(?:[\w.-]+\/){1,8}[\w.-]+/gu)) add(match[0]);
	for (const match of text.matchAll(/\b[A-Z]{2,8}\b/gu)) add(match[0]);
	for (const match of text.matchAll(/\b[A-Z][a-z0-9]+(?:[A-Z][A-Za-z0-9]+)+\b/gu)) add(match[0]);
	for (const match of text.matchAll(/["“]([^"”\n]{2,40})["”]/gu)) add(match[1]);
	for (const match of text.matchAll(/@([A-Za-z0-9_.-]{2,32})/gu)) add(match[1]);
	return [...entities].slice(0, 10);
}
function extractKeywords(text) {
	const tokens = tokenizeContextText(text);
	const freq = /* @__PURE__ */ new Map();
	for (const token of tokens) {
		if (token.length < 2 && !/^\d+$/u.test(token)) continue;
		freq.set(token, (freq.get(token) ?? 0) + 1);
	}
	return [...freq.entries()].sort((a, b) => b[1] - a[1] || b[0].length - a[0].length || a[0].localeCompare(b[0])).slice(0, 8).map(([token]) => token);
}
function tagsForKind(kind, network, text, attributes) {
	const tags = /* @__PURE__ */ new Set([kind, network]);
	if (attributes?.tool !== void 0) tags.add(`tool:${String(attributes.tool)}`);
	if (attributes?.path !== void 0) {
		const path = String(attributes.path);
		tags.add("artifact");
		const match = path.match(/\.([A-Za-z0-9]{1,8})$/u);
		if (match?.[1] !== void 0) tags.add(`ext:${match[1].toLowerCase()}`);
	}
	if (/\b(typescript|javascript|node|swift|android|harmonyos|watchos|kotlin|python|rust|go|java)\b/iu.test(text)) {
		const tech = text.match(/\b(typescript|javascript|node|swift|android|harmonyos|watchos|kotlin|python|rust|go|java)\b/iu)?.[1];
		if (tech !== void 0) tags.add(`tech:${tech.toLowerCase()}`);
	}
	if (/\b(windows|macos|linux|ios|watchos|android)\b|Windows|macOS|Linux|鸿蒙|小米|华为|手表/iu.test(text)) tags.add("platform");
	if (/(?:^|\s)system:|架构|architecture|模块|module/iu.test(text)) tags.add("architecture");
	return [...tags].slice(0, 10);
}
function buildNoteContext(kind, network, entities, keywords) {
	const parts = [`${kind}/${network}`];
	if (keywords.length > 0) parts.push(`topics: ${keywords.slice(0, 4).join(", ")}`);
	if (entities.length > 0) parts.push(`entities: ${entities.slice(0, 4).join(", ")}`);
	return parts.join(" · ");
}
function emptyReport() {
	return {
		episodesAdded: 0,
		notesAdded: 0,
		notesUpdated: 0,
		notesInvalidated: 0,
		notesEvolved: 0,
		notesDeduped: 0,
		rejectedSensitive: 0,
		skipped: 0
	};
}
function maintenanceState() {
	return {
		totalCompacted: 0,
		totalMerged: 0,
		totalArchived: 0,
		totalExpired: 0
	};
}
function createEmptyMemoryBank(bankId, now = Date.now()) {
	return {
		schemaVersion: 1,
		engineVersion: MEMORY_BANK_ENGINE_VERSION,
		bankId,
		createdAt: now,
		updatedAt: now,
		episodeSeq: 0,
		policy: { ...DEFAULT_MEMORY_POLICY },
		notes: [],
		episodes: [],
		maintenance: maintenanceState()
	};
}
/** 兼容旧版本/损坏字段的加载修复。 */
function sanitizeLoadedBank(raw, bankId, now = Date.now()) {
	if (raw === null || typeof raw !== "object") return createEmptyMemoryBank(bankId, now);
	const record = raw;
	const bank = createEmptyMemoryBank(bankId, now);
	bank.createdAt = typeof record.createdAt === "number" && Number.isFinite(record.createdAt) ? record.createdAt : now;
	bank.updatedAt = typeof record.updatedAt === "number" && Number.isFinite(record.updatedAt) ? record.updatedAt : now;
	bank.episodeSeq = typeof record.episodeSeq === "number" && Number.isFinite(record.episodeSeq) ? Math.max(0, Math.floor(record.episodeSeq)) : 0;
	bank.policy = {
		...DEFAULT_MEMORY_POLICY,
		...record.policy ?? {}
	};
	bank.maintenance = {
		...maintenanceState(),
		...record.maintenance ?? {}
	};
	bank.notes = Array.isArray(record.notes) ? record.notes.filter((note) => note !== null && typeof note === "object" && typeof note.id === "string") : [];
	bank.episodes = Array.isArray(record.episodes) ? record.episodes.filter((episode) => episode !== null && typeof episode === "object" && typeof episode.id === "string") : [];
	return bank;
}
function createEpisode(bank, sessionHash, text, source, now, seq) {
	bank.episodeSeq += 1;
	const safe = redactMemorySensitive(text).text;
	const episode = {
		id: `ep_${String(bank.episodeSeq).padStart(6, "0")}_${sha1(`${bank.bankId}:${now}:${safe}`).slice(0, 8)}`,
		bankId: bank.bankId,
		episodeSeq: bank.episodeSeq,
		at: now,
		source,
		sessionHash,
		...seq !== void 0 ? { seq } : {},
		text: clip$1(safe, 6e3),
		noteIds: []
	};
	bank.episodes.push(episode);
	if (bank.episodes.length > MAX_EPISODES) bank.episodes.splice(0, bank.episodes.length - MAX_EPISODES);
	return episode;
}
function noteFingerprint(note) {
	return normalizeForFingerprint(note.content);
}
function findTopSimilar(bank, vector, excludeId, limit = 8) {
	const scored = [];
	for (const note of bank.notes) {
		if (note.id === excludeId || note.lifecycle === "expired") continue;
		const similarity = cosine(vector, embeddingForNote(note));
		if (similarity > .08) scored.push({
			note,
			similarity
		});
	}
	scored.sort((a, b) => b.similarity - a.similarity);
	return scored.slice(0, limit);
}
function addLink(note, link) {
	const existing = note.links.find((item) => item.to === link.to);
	if (existing !== void 0) {
		if (existing.type === link.type) {
			existing.weight = Math.max(existing.weight, link.weight);
			return;
		}
		if (note.links.length >= MAX_LINKS_PER_NOTE) return;
		note.links.push(link);
		return;
	}
	if (note.links.length >= MAX_LINKS_PER_NOTE) {
		const weakestIndex = note.links.reduce((best, item, index) => item.weight < note.links[best].weight ? index : best, 0);
		if (note.links[weakestIndex] !== void 0 && note.links[weakestIndex].weight < link.weight) note.links[weakestIndex] = link;
		return;
	}
	note.links.push(link);
}
function addReciprocalLink(bank, from, toId, type, weight, reason, now) {
	const target = bank.notes.find((note) => note.id === toId);
	if (target === void 0 || target.id === from.id) return;
	addLink(target, {
		to: from.id,
		type,
		weight: round(weight, 3),
		createdAt: now,
		reason
	});
}
function mergeEvidence(note, evidence) {
	if (note.evidence.some((item) => item.episodeId === evidence.episodeId && item.quote === evidence.quote)) return false;
	note.evidence.push(evidence);
	if (note.evidence.length > MAX_EVIDENCE_PER_NOTE) note.evidence.splice(0, note.evidence.length - MAX_EVIDENCE_PER_NOTE);
	return true;
}
function isContradiction(oldNote, newText, similarity, newKind) {
	if (oldNote.network === "opinion" || newKind === "question" || newKind === "error" || newKind === "artifact") return false;
	const oldKv = parseKeyValue(oldNote.content);
	const newKv = parseKeyValue(newText);
	if (oldKv !== void 0 && newKv !== void 0 && oldKv.key === newKv.key && normalizeForFingerprint(oldKv.value) !== normalizeForFingerprint(newKv.value)) return true;
	if (newKind !== oldNote.kind) return false;
	if (SUPERSEDE_RE.test(newText)) return similarity >= .22;
	const oldNegated = CONTRADICT_RE.test(oldNote.content);
	const newNegated = CONTRADICT_RE.test(newText);
	const oldKvTokens = new Set(tokenizeContextText(oldNote.content));
	const newTokens = tokenizeContextText(newText);
	const jaccard = new Set(newTokens.filter((token) => oldKvTokens.has(token))).size / ((/* @__PURE__ */ new Set([...oldKvTokens, ...newTokens])).size || 1);
	if (oldNegated !== newNegated && jaccard >= .45 && similarity >= .35) return true;
	return false;
}
function invalidateNote(oldNote, newNote, now) {
	oldNote.validTo = now;
	oldNote.invalidAt = now;
	oldNote.updatedAt = now;
	if (!oldNote.supersededBy.includes(newNote.id)) oldNote.supersededBy.push(newNote.id);
	if (oldNote.lifecycle === "active" || oldNote.lifecycle === "warm") oldNote.lifecycle = "archived";
	if (!newNote.supersedes.includes(oldNote.id)) newNote.supersedes.push(oldNote.id);
	addLink(newNote, {
		to: oldNote.id,
		type: "causal",
		weight: .85,
		createdAt: now,
		reason: "superseded"
	});
}
/** 写入一条候选记忆：去重、冲突失效、链接生成与元数据演化。 */
function retainCandidate(bank, candidate, episode, sessionHash, now, report) {
	let content = normalizeSpace(candidate.content);
	if (content.length < 4) {
		report.skipped += 1;
		return;
	}
	const redacted = redactMemorySensitive(content);
	if (redacted.redacted) {
		content = redacted.text;
		if (content.replace(/\[REDACTED:[^\]]+\]/gu, "").replace(/[\s\p{P}]+/gu, "").length < 4) {
			report.rejectedSensitive += 1;
			return;
		}
	}
	content = clip$1(content, bank.policy.maxContentChars);
	const fingerprint = normalizeForFingerprint(content);
	if (fingerprint.length < 4) {
		report.skipped += 1;
		return;
	}
	const vector = embedText(content);
	const existingExact = bank.notes.find((note) => note.lifecycle !== "expired" && noteFingerprint(note) === fingerprint);
	if (existingExact !== void 0) {
		if (mergeEvidence(existingExact, {
			episodeId: episode.id,
			...candidate.sourceSeq !== void 0 ? { seq: candidate.sourceSeq } : {},
			at: now,
			quote: clip$1(content, 600),
			source: candidate.origin ?? "context"
		})) report.notesDeduped += 1;
		existingExact.updatedAt = now;
		existingExact.lastAccessedAt = Math.max(existingExact.lastAccessedAt, now);
		existingExact.confidence = clamp01(Math.max(existingExact.confidence, candidate.confidence ?? .7) + .02);
		existingExact.importance = clamp01(Math.max(existingExact.importance, candidate.importance ?? importanceForKind(candidate.kind)));
		if (existingExact.lifecycle === "archived" && existingExact.supersededBy.length === 0) existingExact.lifecycle = "warm";
		for (const seq of candidate.sourceSeqs ?? (candidate.sourceSeq !== void 0 ? [candidate.sourceSeq] : [])) if (!existingExact.sourceSeqs.includes(seq)) existingExact.sourceSeqs.push(seq);
		if (!episode.noteIds.includes(existingExact.id)) episode.noteIds.push(existingExact.id);
		return existingExact;
	}
	const neighbors = findTopSimilar(bank, vector, void 0, Math.max(bank.policy.maxLinksPerNote, 12));
	const nearDuplicate = neighbors.find((item) => item.similarity >= .94 && item.note.kind === candidate.kind && item.note.network !== "opinion");
	if (nearDuplicate !== void 0) {
		const note = nearDuplicate.note;
		if (mergeEvidence(note, {
			episodeId: episode.id,
			...candidate.sourceSeq !== void 0 ? { seq: candidate.sourceSeq } : {},
			at: now,
			quote: clip$1(content, 600),
			source: candidate.origin ?? "context"
		})) report.notesDeduped += 1;
		note.confidence = clamp01(Math.max(note.confidence, candidate.confidence ?? .7) + .015);
		note.updatedAt = now;
		note.lastAccessedAt = Math.max(note.lastAccessedAt, now);
		for (const tag of candidate.tags ?? []) if (!note.tags.includes(tag) && note.tags.length < 12) note.tags.push(tag);
		if (!episode.noteIds.includes(note.id)) episode.noteIds.push(note.id);
		return note;
	}
	const kind = candidate.kind;
	const network = candidate.network ?? networkForKind(kind);
	const keywords = extractKeywords(content);
	const entities = extractEntities(content);
	const attributes = candidate.attributes ?? {};
	const tags = [.../* @__PURE__ */ new Set([...tagsForKind(kind, network, content, attributes), ...candidate.tags ?? []])].slice(0, 12);
	const note = {
		id: `mn_${sha1(`${bank.bankId}:${fingerprint}:${now}`).slice(0, 12)}`,
		bankId: bank.bankId,
		network,
		kind,
		content,
		summary: clip$1(content, 180),
		keywords,
		tags,
		context: candidate.context ?? buildNoteContext(kind, network, entities, keywords),
		createdAt: now,
		updatedAt: now,
		mentionedAt: now,
		validFrom: now,
		lastAccessedAt: now,
		accessCount: 0,
		importance: clamp01(candidate.importance ?? importanceForKind(kind)),
		confidence: clamp01(candidate.confidence ?? .72),
		pinned: candidate.pinned === true || kind === "goal" && /必须|never|严禁/iu.test(content),
		lifecycle: "active",
		origin: candidate.origin ?? "context",
		sourceSessionHash: sessionHash,
		sourceSeqs: [...new Set(candidate.sourceSeqs ?? (candidate.sourceSeq !== void 0 ? [candidate.sourceSeq] : []))],
		entities,
		links: [],
		evidence: [{
			episodeId: episode.id,
			...candidate.sourceSeq !== void 0 ? { seq: candidate.sourceSeq } : {},
			at: now,
			quote: clip$1(content, 600),
			source: candidate.origin ?? "context"
		}],
		supersedes: [],
		supersededBy: [],
		evolutions: 0,
		...Object.keys(attributes).length > 0 ? { attributes } : {}
	};
	bank.notes.push(note);
	episode.noteIds.push(note.id);
	report.notesAdded += 1;
	for (const item of neighbors) {
		if (item.note.lifecycle === "expired" || item.note.supersededBy.length > 0) continue;
		if (isContradiction(item.note, content, item.similarity, kind)) {
			invalidateNote(item.note, note, now);
			report.notesInvalidated += 1;
		}
	}
	const linkTargets = neighbors.filter((item) => item.note.lifecycle !== "expired" && item.note.id !== note.id && item.note.supersededBy.length === 0).slice(0, bank.policy.maxLinksPerNote);
	for (const item of linkTargets) {
		if (item.similarity >= .2) {
			addLink(note, {
				to: item.note.id,
				type: "semantic",
				weight: round(item.similarity, 3),
				createdAt: now,
				reason: "embedding-cosine"
			});
			addReciprocalLink(bank, note, item.note.id, "semantic", item.similarity, "embedding-cosine", now);
		}
		const sharedEntities = entities.filter((entity) => item.note.entities.includes(entity));
		if (sharedEntities.length > 0) {
			const weight = clamp01(.55 + .1 * sharedEntities.length);
			addLink(note, {
				to: item.note.id,
				type: "entity",
				weight: round(weight, 3),
				createdAt: now,
				reason: `shared:${sharedEntities.slice(0, 3).join(",")}`
			});
			addReciprocalLink(bank, note, item.note.id, "entity", weight, "shared-entity", now);
		}
		if (Math.abs(item.note.createdAt - now) <= 3e5 && item.similarity >= .12) {
			addLink(note, {
				to: item.note.id,
				type: "temporal",
				weight: .4,
				createdAt: now,
				reason: "same-ingest-window"
			});
			addReciprocalLink(bank, note, item.note.id, "temporal", .4, "temporal-proximity", now);
		}
		const oldAttrPath = item.note.attributes?.path;
		if (typeof oldAttrPath === "string" && oldAttrPath === note.attributes?.path) addLink(note, {
			to: item.note.id,
			type: "causal",
			weight: .65,
			createdAt: now,
			reason: `same-artifact:${oldAttrPath}`
		});
		if (item.similarity >= .45 && item.note.network !== "opinion" && item.note.evolutions < 24) {
			const evolvedKeywords = (/* @__PURE__ */ new Set([...item.note.keywords, ...keywords])).size;
			const evolvedTags = (/* @__PURE__ */ new Set([...item.note.tags, ...tags])).size;
			const nextContext = clip$1(`${item.note.context} · related:${keywords.slice(0, 2).join(",")}`, 320);
			if (evolvedKeywords > item.note.keywords.length || evolvedTags > item.note.tags.length || nextContext !== item.note.context) {
				item.note.keywords = [.../* @__PURE__ */ new Set([...item.note.keywords, ...keywords])].slice(0, 10);
				item.note.tags = [.../* @__PURE__ */ new Set([...item.note.tags, ...tags])].slice(0, 12);
				item.note.context = nextContext;
				item.note.evolutions += 1;
				item.note.updatedAt = now;
				item.note.confidence = clamp01(item.note.confidence + .01);
				report.notesEvolved += 1;
				report.notesUpdated += 1;
			}
		}
	}
	return note;
}
function candidatesFromSnapshot(snapshot, now) {
	const ledger = buildContextIntelligence(snapshot, {
		now,
		maxItems: 1
	}).memory.ledger;
	const candidates = [];
	const seen = /* @__PURE__ */ new Set();
	const push = (candidate) => {
		const key = normalizeForFingerprint(candidate.content);
		if (key.length < 4 || seen.has(key)) return;
		seen.add(key);
		candidates.push(candidate);
	};
	for (const goal of ledger.goals.slice(-6)) push({
		content: goal,
		kind: "goal",
		importance: .86,
		pinned: true,
		origin: "context"
	});
	for (const decision of ledger.decisions.slice(-8)) push({
		content: decision,
		kind: "decision",
		importance: .84,
		origin: "context"
	});
	for (const constraint of ledger.constraints.slice(-8)) push({
		content: constraint,
		kind: "constraint",
		importance: .92,
		pinned: true,
		origin: "context"
	});
	for (const question of ledger.openQuestions.slice(-4)) push({
		content: question,
		kind: "question",
		importance: .58,
		origin: "context"
	});
	for (const artifact of ledger.artifacts.slice(0, 12)) push({
		content: `Artifact ${artifact.path} (${artifact.kind}, ${artifact.count}x, last seq ${artifact.lastSeq}${artifact.error ? ", error" : ""})`,
		kind: "artifact",
		importance: artifact.error ? .7 : .6,
		tags: ["artifact"],
		attributes: {
			path: artifact.path,
			artifactKind: artifact.kind,
			lastSeq: artifact.lastSeq,
			error: artifact.error
		},
		origin: "context"
	});
	for (const error of ledger.openErrors.slice(-4)) push({
		content: `Open error at seq ${error.seq}${error.tool ? ` in ${error.tool}` : ""}: ${error.preview}`,
		kind: "error",
		importance: .78,
		tags: ["error"],
		...error.tool !== void 0 ? { attributes: {
			tool: error.tool,
			seq: error.seq
		} } : { attributes: { seq: error.seq } },
		origin: "context"
	});
	const recent = [...snapshot.nodes ?? []].slice(-36);
	for (const node of recent) {
		if (candidates.length >= MAX_CANDIDATES_PER_INGEST) break;
		const text = normalizeSpace(node.text ?? "");
		if (text.length < 8) continue;
		if (node.cat === "tool") {
			if (node.err !== true && !ERROR_RE.test(text)) continue;
			push({
				content: `Tool ${node.tool ?? "tool"} failed at seq ${node.seq}: ${clip$1(text, 320)}`,
				kind: "error",
				importance: .76,
				sourceSeq: node.seq,
				...node.tool !== void 0 ? { attributes: {
					tool: node.tool,
					seq: node.seq
				} } : {},
				origin: "context"
			});
			continue;
		}
		if (node.cat === "user") {
			const kind = CONSTRAINT_RE.test(text) ? "constraint" : DECISION_RE.test(text) || /请|需要|希望|实现|修复|优化|支持/u.test(text) ? "goal" : "event";
			push({
				content: clip$1(text, 600),
				kind,
				network: kind === "event" ? "experience" : "world",
				importance: kind === "goal" || kind === "constraint" ? .85 : .58,
				sourceSeq: node.seq,
				origin: "context"
			});
			continue;
		}
		if (node.cat === "assistant") {
			if (text.length < 24) continue;
			const kind = DECISION_RE.test(text) ? "decision" : CONSTRAINT_RE.test(text) ? "constraint" : QUESTION_RE.test(text) ? "question" : "event";
			push({
				content: clip$1(text, 600),
				kind,
				network: kind === "event" ? "experience" : void 0,
				importance: kind === "decision" || kind === "constraint" ? .78 : .5,
				sourceSeq: node.seq,
				origin: "context"
			});
			continue;
		}
	}
	return {
		text: [
			snapshot.lastUser ? `user: ${clip$1(snapshot.lastUser, 400)}` : "",
			ledger.goals.length > 0 ? `goals: ${ledger.goals.slice(-3).join(" | ")}` : "",
			ledger.decisions.length > 0 ? `decisions: ${ledger.decisions.slice(-3).join(" | ")}` : "",
			ledger.constraints.length > 0 ? `constraints: ${ledger.constraints.slice(-3).join(" | ")}` : "",
			ledger.openErrors.length > 0 ? `errors: ${ledger.openErrors.slice(-2).map((item) => item.preview).join(" | ")}` : ""
		].filter(Boolean).join("\n") || "empty snapshot",
		candidates: candidates.slice(0, MAX_CANDIDATES_PER_INGEST)
	};
}
/** 从外部会话时间线快照摄取记忆。 */
function ingestSnapshotIntoBank(bank, snapshot, sessionHash, now = Date.now()) {
	const report = emptyReport();
	const extracted = candidatesFromSnapshot(snapshot, now);
	const episode = createEpisode(bank, sessionHash, extracted.text, "context", now);
	report.episodesAdded += 1;
	for (const candidate of extracted.candidates) retainCandidate(bank, candidate, episode, sessionHash, now, report);
	if (report.notesAdded + report.notesUpdated + report.notesDeduped + report.notesEvolved > 0) bank.updatedAt = now;
	return report;
}
function classifyManualKind(text, network) {
	if (PREFERENCE_RE.test(text)) return {
		kind: "preference",
		network: network ?? "world"
	};
	if (CONSTRAINT_RE.test(text)) return {
		kind: "constraint",
		network: network ?? "world"
	};
	if (ERROR_RE.test(text)) return {
		kind: "error",
		network: network ?? "world"
	};
	if (QUESTION_RE.test(text)) return {
		kind: "question",
		network: network ?? "world"
	};
	if (DECISION_RE.test(text)) return {
		kind: "decision",
		network: network ?? "world"
	};
	if (/^(?:remember|记住|记下|remember that)[:：\s]/iu.test(text)) return {
		kind: "fact",
		network: network ?? "world"
	};
	return {
		kind: "fact",
		network: network ?? "world"
	};
}
/** 手动写入一段记忆文本；按行/句号拆分为最多 6 条粗粒度事实。 */
function retainTextIntoBank(bank, input, sessionHash, now = Date.now()) {
	const report = emptyReport();
	const clean = normalizeSpace(input.text.slice(0, 32e3));
	if (clean === "") {
		report.skipped += 1;
		return report;
	}
	const parts = clean.split(/\n+|(?<=[。！？!?；;])\s*/u).map((part) => normalizeSpace(part.replace(/^[-*•\d.)、]+\s*/u, ""))).filter((part) => part.length >= 4 && !/^(?:remember|记住|请记住|记一下)[:：]?$/iu.test(part));
	const segments = (parts.length > 0 ? parts : [clean]).slice(0, 6);
	const episode = createEpisode(bank, sessionHash, clean, "manual", now);
	report.episodesAdded += 1;
	for (const segment of segments) {
		const classified = classifyManualKind(segment, input.network);
		retainCandidate(bank, {
			content: segment,
			kind: classified.kind,
			network: classified.network,
			importance: input.importance,
			pinned: input.pinned,
			tags: input.tags,
			origin: "manual"
		}, episode, sessionHash, now, report);
	}
	if (report.notesAdded + report.notesUpdated + report.notesDeduped + report.notesEvolved > 0) bank.updatedAt = now;
	return report;
}
/** 构建 TokenMizer 风格恢复 checkpoint。 */
function buildMemoryCheckpoint(bank, now = Date.now()) {
	const usable = bank.notes.filter((note) => note.lifecycle !== "expired" && note.supersededBy.length === 0).sort((a, b) => b.importance - a.importance || b.updatedAt - a.updatedAt);
	const pick = (kind, limit) => usable.filter((note) => note.kind === kind).slice(0, limit);
	const goal = pick("goal", 1)[0];
	const decisions = pick("decision", 4).map((note) => clip$1(note.summary, 100));
	const constraints = pick("constraint", 4).map((note) => clip$1(note.summary, 100));
	const openTasks = [...pick("task", 2).map((note) => clip$1(note.summary, 90)), ...pick("question", 3).map((note) => clip$1(note.summary, 90))].slice(0, 4);
	const openErrors = pick("error", 3).map((note) => clip$1(note.summary, 90));
	const resolvedErrors = bank.notes.filter((note) => note.kind === "error" && (note.supersededBy.length > 0 || note.invalidAt !== void 0)).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 2).map((note) => clip$1(note.summary, 80));
	const artifacts = pick("artifact", 6).map((note) => typeof note.attributes?.path === "string" ? note.attributes.path : clip$1(note.summary, 80));
	const line = (label, values) => values.length === 0 ? "" : `${label}: ${values.join("; ")}`;
	const resumeBlock = clip$1([
		goal ? `Goal: ${clip$1(goal.summary, 120)}` : "",
		line("Decisions", decisions.slice(0, 2)),
		line("Constraints", constraints.slice(0, 2)),
		line("Open", openTasks.slice(0, 2)),
		line("Errors", openErrors.slice(0, 2)),
		line("Files", artifacts.slice(0, 3))
	].filter((part) => part !== "").join(" | ") || "No durable memory yet.", 360);
	return {
		goal: goal !== void 0 ? clip$1(goal.content, 240) : null,
		decisions,
		constraints,
		openTasks,
		resolvedErrors,
		openErrors,
		artifacts,
		resumeBlock
	};
}
function bankCounts(bank) {
	const counts = {
		notes: bank.notes.length,
		active: 0,
		warm: 0,
		archived: 0,
		expired: 0,
		pinned: 0,
		episodes: bank.episodes.length,
		links: 0,
		entities: 0,
		opinions: 0
	};
	const entities = /* @__PURE__ */ new Set();
	for (const note of bank.notes) {
		counts[note.lifecycle] += 1;
		if (note.pinned) counts.pinned += 1;
		counts.links += note.links.length;
		for (const entity of note.entities) entities.add(entity);
		if (note.network === "opinion") counts.opinions += 1;
	}
	counts.entities = entities.size;
	return counts;
}
function buildMemoryBankStatus(bank, now = Date.now()) {
	const counts = bankCounts(bank);
	const networks = {
		world: 0,
		experience: 0,
		observation: 0,
		opinion: 0
	};
	const lifecycle = {
		active: 0,
		warm: 0,
		archived: 0,
		expired: 0
	};
	const usable = bank.notes.filter((note) => note.lifecycle !== "expired");
	let freshnessSum = 0;
	let confidenceSum = 0;
	let stale = 0;
	let linked = 0;
	let tokenEstimate = 0;
	for (const note of bank.notes) {
		networks[note.network] += 1;
		lifecycle[note.lifecycle] += 1;
		if (note.lifecycle === "expired") continue;
		const freshness = memoryFreshness(note, now, bank.policy);
		freshnessSum += freshness;
		confidenceSum += note.confidence;
		if ((note.lifecycle === "active" || note.lifecycle === "warm") && freshness < bank.policy.freshnessThreshold) stale += 1;
		if (note.links.length > 0) linked += 1;
		tokenEstimate += estimateMemoryTokens(note.content);
	}
	const usableCount = Math.max(1, usable.length);
	const freshness = usable.length === 0 ? 1 : round(freshnessSum / usableCount, 3);
	const avgConfidence = usable.length === 0 ? 1 : round(confidenceSum / usableCount, 3);
	const coherence = usable.length <= 1 ? 1 : round(linked / usable.length, 3);
	const activeWarm = counts.active + counts.warm;
	const capacityUsagePct = round(activeWarm / Math.max(1, bank.policy.capacity) * 100, 2);
	const staleRatio = activeWarm === 0 ? 0 : round(stale / activeWarm, 3);
	const capacityPenalty = capacityUsagePct > 80 ? (capacityUsagePct - 80) / 20 * .22 : 0;
	const score = round(clamp01(.34 * freshness + .22 * avgConfidence + .22 * coherence + .22 * (1 - staleRatio) - capacityPenalty) * 100, 1);
	const grade = score >= 85 ? "excellent" : score >= 70 ? "good" : score >= 50 ? "fair" : "poor";
	return {
		schemaVersion: 1,
		engine: {
			name: "metasteer-memory-bank",
			version: MEMORY_BANK_ENGINE_VERSION,
			scope: "external-only",
			storage: "plugin-state",
			promptInjection: false
		},
		bankId: bank.bankId,
		sessionScoped: true,
		generatedAt: now,
		counts,
		networks,
		lifecycle,
		health: {
			score,
			grade,
			freshness,
			avgConfidence,
			coherence,
			capacityUsagePct,
			staleRatio
		},
		governance: {
			decay: {
				etaHours: bank.policy.decayEtaHours,
				kappa: bank.policy.decayKappa,
				freshnessThreshold: bank.policy.freshnessThreshold,
				expireThreshold: bank.policy.expireThreshold
			},
			capacity: bank.policy.capacity,
			activeCapacity: activeWarm,
			tokenEstimate,
			lastMaintenanceAt: bank.maintenance.lastMaintenanceAt ?? null,
			lastCompactionAt: bank.maintenance.lastCompactionAt ?? null,
			totalCompacted: bank.maintenance.totalCompacted,
			totalMerged: bank.maintenance.totalMerged,
			totalArchived: bank.maintenance.totalArchived,
			totalExpired: bank.maintenance.totalExpired
		},
		policy: { ...bank.policy },
		checkpoint: buildMemoryCheckpoint(bank, now),
		capabilities: [
			"retain",
			"recall",
			"reflect",
			"peek",
			"drill",
			"compact",
			"forget",
			"checkpoint",
			"hybrid-4way-rrf-rerank",
			"bitemporal-invalidation",
			"zettelkasten-linking",
			"memory-evolution",
			"weibull-forgetting",
			"ground-truth-anchor",
			"guarded-compression"
		],
		isolation: {
			externalOnly: true,
			dshUi: false,
			promptInjection: false,
			projectNamespace: "metasteerMemoryBank",
			routeNamespace: "/api/metasteer-context/memory",
			storageRoot: "plugin-state",
			conflictsWithOfficialContext: false
		}
	};
}
function startOfDay(time) {
	const date = new Date(time);
	return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}
function parseTemporalQuery(query, now) {
	const normalized = query.normalize("NFKC");
	const iso = normalized.match(/(\d{4})[-/.年](\d{1,2})(?:[-/.月](\d{1,2}))?/u);
	if (iso !== null) {
		const year = Number(iso[1]);
		const month = Number(iso[2]);
		const day = iso[3] !== void 0 ? Number(iso[3]) : void 0;
		if (year >= 1970 && year <= 2200 && month >= 1 && month <= 12) {
			if (day !== void 0 && day >= 1 && day <= 31) {
				const from = new Date(year, month - 1, day).getTime();
				return {
					from,
					to: from + 24 * MS_HOUR - 1,
					label: iso[0]
				};
			}
			return {
				from: new Date(year, month - 1, 1).getTime(),
				to: new Date(year, month, 1).getTime() - 1,
				label: iso[0]
			};
		}
	}
	const dayStart = startOfDay(now);
	if (/昨[天日]|yesterday/iu.test(normalized)) return {
		from: dayStart - 24 * MS_HOUR,
		to: dayStart - 1,
		label: "yesterday"
	};
	if (/今[天日]|today/iu.test(normalized)) return {
		from: dayStart,
		to: dayStart + 24 * MS_HOUR - 1,
		label: "today"
	};
	if (/本周|这周|this week/iu.test(normalized)) {
		const from = dayStart - (new Date(now).getDay() + 6) % 7 * 24 * MS_HOUR;
		return {
			from,
			to: from + 168 * MS_HOUR - 1,
			label: "this week"
		};
	}
	if (/上周|last week/iu.test(normalized)) {
		const to = dayStart - (new Date(now).getDay() + 6) % 7 * 24 * MS_HOUR - 1;
		return {
			from: to - 168 * MS_HOUR + 1,
			to,
			label: "last week"
		};
	}
	if (/本月|这个月|this month/iu.test(normalized)) {
		const date = new Date(now);
		return {
			from: new Date(date.getFullYear(), date.getMonth(), 1).getTime(),
			to: new Date(date.getFullYear(), date.getMonth() + 1, 1).getTime() - 1,
			label: "this month"
		};
	}
	if (/上个月|last month/iu.test(normalized)) {
		const date = new Date(now);
		return {
			from: new Date(date.getFullYear(), date.getMonth() - 1, 1).getTime(),
			to: new Date(date.getFullYear(), date.getMonth(), 1).getTime() - 1,
			label: "last month"
		};
	}
	return {
		from: null,
		to: null,
		label: null
	};
}
function noteView(note, now, policy) {
	const text = `${note.content}\n${note.summary}\n${note.keywords.join(" ")}\n${note.tags.join(" ")}\n${note.context}`;
	const tokens = tokenizeContextText(text);
	return {
		note,
		tokens,
		tf: termFreq(tokens),
		length: Math.max(1, tokens.length),
		vec: embeddingForNote(note),
		freshness: memoryFreshness(note, now, policy),
		text
	};
}
function termFreq(tokens) {
	const tf = /* @__PURE__ */ new Map();
	for (const token of tokens) tf.set(token, (tf.get(token) ?? 0) + 1);
	return tf;
}
function overlapsTemporalRange(note, range, now) {
	if (range.from === null || range.to === null) return true;
	const start = note.validFrom ?? note.createdAt;
	const end = note.validTo ?? note.expiredAt ?? now;
	return start <= range.to && end >= range.from;
}
function itemOf(note, now, policy, extra) {
	const item = {
		id: note.id,
		network: note.network,
		kind: note.kind,
		content: extra.contentMax !== void 0 ? clip$1(note.content, extra.contentMax) : note.content,
		summary: note.summary,
		context: note.context,
		keywords: [...note.keywords],
		tags: [...note.tags],
		score: round(extra.score, 4),
		channels: extra.channels,
		rrfScore: round(extra.rrfScore, 6),
		importance: round(note.importance, 3),
		confidence: round(note.confidence, 3),
		freshness: round(extra.freshness, 4),
		lifecycle: note.lifecycle,
		pinned: note.pinned,
		createdAt: note.createdAt,
		updatedAt: note.updatedAt,
		...note.validFrom !== void 0 ? { validFrom: note.validFrom } : {},
		...note.validTo !== void 0 ? { validTo: note.validTo } : {},
		...note.invalidAt !== void 0 ? { invalidAt: note.invalidAt } : {},
		accessCount: note.accessCount,
		entities: [...note.entities],
		evidenceCount: note.evidence.length,
		source: note.origin,
		...extra.contentMax !== void 0 && note.content.length > extra.contentMax ? { contentTruncated: true } : {}
	};
	if (extra.includeLinks === true) item.links = note.links.map((link) => ({
		to: link.to,
		type: link.type,
		weight: link.weight,
		...link.reason !== void 0 ? { preview: link.reason } : {}
	}));
	return item;
}
function computeRecall(bank, options = {}) {
	const now = options.now ?? Date.now();
	const queryText = normalizeSpace(options.query ?? "");
	const tokenBudget = clamp(Math.floor(options.tokenBudget ?? DEFAULT_TOKEN_BUDGET), 48, MAX_TOKEN_BUDGET);
	const limit = clamp(Math.floor(options.limit ?? 12), 1, MAX_QUERY_ITEMS);
	const temporalRange = parseTemporalQuery(queryText, now);
	const views = bank.notes.filter((note) => note.lifecycle !== "expired" && (options.includeSuperseded === true || note.supersededBy.length === 0)).map((note) => noteView(note, now, bank.policy));
	const byId = new Map(views.map((view) => [view.note.id, view]));
	const queryTokens = tokenizeContextText(queryText);
	const queryVec = queryTokens.length > 0 ? embedText(queryText) : new Float64Array(EMBED_DIMS);
	const channels = {
		dense: {
			ids: [],
			scores: /* @__PURE__ */ new Map()
		},
		bm25: {
			ids: [],
			scores: /* @__PURE__ */ new Map()
		},
		graph: {
			ids: [],
			scores: /* @__PURE__ */ new Map()
		},
		temporal: {
			ids: [],
			scores: /* @__PURE__ */ new Map()
		}
	};
	const channelFor = /* @__PURE__ */ new Map();
	const touch = (channel, id, score) => {
		const target = channels[channel];
		target.scores.set(id, Math.max(target.scores.get(id) ?? 0, score));
		let set = channelFor.get(id);
		if (set === void 0) {
			set = /* @__PURE__ */ new Set();
			channelFor.set(id, set);
		}
		set.add(channel);
	};
	const denseScores = /* @__PURE__ */ new Map();
	const lexicalScores = /* @__PURE__ */ new Map();
	if (queryTokens.length > 0 && views.length > 0) {
		for (const view of views) {
			const similarity = Math.max(0, cosine(queryVec, view.vec));
			if (similarity > .01) denseScores.set(view.note.id, similarity);
		}
		const denseRanked = [...denseScores.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 32);
		for (const [id, score] of denseRanked) {
			channels.dense.ids.push(id);
			touch("dense", id, score);
		}
		const df = /* @__PURE__ */ new Map();
		let totalLength = 0;
		for (const view of views) {
			totalLength += view.length;
			for (const term of view.tf.keys()) df.set(term, (df.get(term) ?? 0) + 1);
		}
		const avgLength = totalLength / Math.max(1, views.length);
		const uniqueQuery = [...new Set(queryTokens)];
		const N = views.length;
		for (const view of views) {
			let sum = 0;
			for (const term of uniqueQuery) {
				const tfValue = view.tf.get(term) ?? 0;
				if (tfValue === 0) continue;
				const docFreq = df.get(term) ?? 0;
				const idf = Math.log(1 + (N - docFreq + .5) / (docFreq + .5));
				sum += idf * (tfValue * 2.2 / (tfValue + 1.2 * (.25 + .75 * (view.length / avgLength))));
			}
			if (sum > 0) lexicalScores.set(view.note.id, sum);
		}
		const lexicalRanked = [...lexicalScores.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 32);
		const maxLexical = lexicalRanked[0]?.[1] ?? 1;
		for (const [id, score] of lexicalRanked) {
			channels.bm25.ids.push(id);
			touch("bm25", id, score / maxLexical);
		}
		const seedIds = /* @__PURE__ */ new Set([...channels.dense.ids.slice(0, 6), ...channels.bm25.ids.slice(0, 6)]);
		const activation = /* @__PURE__ */ new Map();
		let frontier = /* @__PURE__ */ new Map();
		for (const id of seedIds) frontier.set(id, 1);
		for (let depth = 1; depth <= 2; depth++) {
			const next = /* @__PURE__ */ new Map();
			for (const [id, weight] of frontier) {
				const view = byId.get(id);
				if (view === void 0) continue;
				for (const link of view.note.links) {
					if (!byId.has(link.to) || link.to === id) continue;
					const propagated = weight * link.weight * Math.pow(.55, depth);
					if (propagated < .02) continue;
					if (propagated > (activation.get(link.to) ?? 0)) {
						activation.set(link.to, propagated);
						next.set(link.to, Math.max(next.get(link.to) ?? 0, propagated));
					}
				}
			}
			frontier = next;
			if (frontier.size === 0) break;
		}
		const graphRanked = [...activation.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 28);
		for (const [id, score] of graphRanked) {
			channels.graph.ids.push(id);
			touch("graph", id, score);
		}
	}
	if (temporalRange.from !== null && temporalRange.to !== null) {
		const temporalRanked = views.filter((view) => overlapsTemporalRange(view.note, temporalRange, now)).sort((a, b) => b.note.mentionedAt - a.note.mentionedAt).slice(0, 32);
		for (const view of temporalRanked) {
			channels.temporal.ids.push(view.note.id);
			touch("temporal", view.note.id, 1);
		}
	} else if (queryText === "") {
		const recentRanked = [...views].sort((a, b) => Number(b.note.pinned) - Number(a.note.pinned) || b.freshness * b.note.importance - a.freshness * a.note.importance || b.note.updatedAt - a.note.updatedAt).slice(0, 48);
		for (const view of recentRanked) {
			channels.temporal.ids.push(view.note.id);
			touch("temporal", view.note.id, .5 + .5 * view.freshness);
		}
	} else {
		const recentRanked = [...views].sort((a, b) => b.note.mentionedAt - a.note.mentionedAt).slice(0, 16);
		for (const view of recentRanked) {
			channels.temporal.ids.push(view.note.id);
			touch("temporal", view.note.id, .4 + .6 * view.freshness);
		}
	}
	const rrf = /* @__PURE__ */ new Map();
	for (const channel of Object.values(channels)) channel.ids.forEach((id, index) => {
		rrf.set(id, (rrf.get(id) ?? 0) + 1 / (RRF_K + index + 1));
	});
	const maxRrf = 1 / 61;
	const maxLexical = Math.max(1e-9, ...[...lexicalScores.values()]);
	const scoreMap = /* @__PURE__ */ new Map();
	const scored = [];
	for (const view of views) {
		const rrfValue = rrf.get(view.note.id) ?? 0;
		const channelNames = [...channelFor.get(view.note.id) ?? []];
		if (channelNames.length === 0) continue;
		const normRrf = clamp01(rrfValue / maxRrf);
		const dense = clamp01(denseScores.get(view.note.id) ?? 0);
		const lexical = clamp01((lexicalScores.get(view.note.id) ?? 0) / maxLexical);
		let score = .4 * normRrf + .11 * dense + .11 * lexical + .12 * view.note.importance + .1 * view.note.confidence + .16 * view.freshness;
		if (view.note.pinned) score += .08;
		if (view.note.lifecycle === "archived") score -= .12;
		else if (view.note.lifecycle === "warm") score -= .03;
		if (view.note.network === "opinion") score -= .02;
		if (view.note.network === "observation") score += .02;
		score = clamp01(score);
		scoreMap.set(view.note.id, {
			score,
			rrf: rrfValue,
			channels: channelNames,
			freshness: view.freshness
		});
		scored.push({
			view,
			score,
			rrf: rrfValue,
			channels: channelNames
		});
	}
	scored.sort((a, b) => b.score - a.score || b.rrf - a.rrf || Number(b.view.note.pinned) - Number(a.view.note.pinned) || b.view.note.updatedAt - a.view.note.updatedAt);
	const rankedIds = scored.map((item) => item.view.note.id);
	const items = [];
	let tokensUsed = 0;
	for (const entry of scored) {
		if (items.length >= limit) break;
		const item = itemOf(entry.view.note, now, bank.policy, {
			score: entry.score,
			rrfScore: entry.rrf,
			channels: entry.channels,
			freshness: entry.view.freshness
		});
		const tokens = estimateMemoryTokens(`${item.content}\n${item.summary}`);
		if (tokensUsed + tokens > tokenBudget) {
			if (items.length === 0) {
				const available = Math.max(24, tokenBudget - 8);
				items.push(itemOf(entry.view.note, now, bank.policy, {
					score: entry.score,
					rrfScore: entry.rrf,
					channels: entry.channels,
					freshness: entry.view.freshness,
					contentMax: available * 2
				}));
				tokensUsed += available;
			}
			continue;
		}
		items.push(item);
		tokensUsed += tokens;
	}
	if (options.recordAccess !== false) for (const item of items) {
		const note = bank.notes.find((entry) => entry.id === item.id);
		if (note === void 0 || note.lifecycle === "expired") continue;
		note.accessCount += 1;
		note.lastAccessedAt = now;
		if (note.lifecycle === "archived" && note.supersededBy.length === 0) note.lifecycle = "warm";
		else if (note.lifecycle === "warm" && note.accessCount >= 3) note.lifecycle = "active";
		note.updatedAt = Math.max(note.updatedAt, note.lastAccessedAt);
	}
	return {
		items,
		totalCandidates: scored.length,
		totalNotes: bank.notes.length,
		tokensUsed,
		tokenBudget,
		temporalRange,
		query: queryText === "" ? null : clip$1(queryText, 200),
		scoreMap,
		rankedIds
	};
}
/** 外部 recall：四路混合检索 + RRF + 重排 + 预算裁剪。 */
function recallMemory(bank, options = {}) {
	const now = options.now ?? Date.now();
	const computed = computeRecall(bank, options);
	return {
		action: "recall",
		bank: buildMemoryBankStatus(bank, now),
		query: computed.query,
		tokenBudget: computed.tokenBudget,
		tokensUsed: computed.tokensUsed,
		totalCandidates: computed.totalCandidates,
		totalNotes: computed.totalNotes,
		strategy: {
			name: "hybrid-4way-rrf-rerank",
			channels: [
				"dense",
				"bm25",
				"graph",
				"temporal"
			],
			fusion: "reciprocal-rank-fusion",
			rerank: "heuristic-cross-encoder",
			rrfK: RRF_K
		},
		temporalRange: computed.temporalRange,
		checkpoint: buildMemoryCheckpoint(bank, now),
		items: computed.items,
		generatedAt: now
	};
}
/** A-MEM 两步读取的第一步：只返回轻量元数据（content 截短），降低 token 消耗。 */
function peekMemory(bank, query, now = Date.now(), limit = 12) {
	const computed = computeRecall(bank, {
		query,
		now,
		limit,
		recordAccess: false
	});
	return {
		action: "peek",
		bank: buildMemoryBankStatus(bank, now),
		query: computed.query,
		items: computed.items.map((item) => ({
			...item,
			content: clip$1(item.content, 140),
			contentTruncated: true
		})),
		totalCandidates: computed.totalCandidates,
		generatedAt: now
	};
}
/** A-MEM 两步读取的第二步：返回完整笔记、证据、链接与一跳邻居预览。 */
function drillMemory(bank, memoryId, now = Date.now()) {
	const note = bank.notes.find((entry) => entry.id === memoryId);
	if (note === void 0) return void 0;
	note.accessCount += 1;
	note.lastAccessedAt = now;
	if (note.lifecycle === "warm" && note.accessCount >= 3) note.lifecycle = "active";
	const byId = new Map(bank.notes.map((entry) => [entry.id, entry]));
	const links = note.links.map((link) => {
		const target = byId.get(link.to);
		return {
			to: link.to,
			type: link.type,
			weight: link.weight,
			...target !== void 0 ? { preview: clip$1(`${target.kind}: ${target.summary}`, 120) } : {}
		};
	});
	const neighbors = note.links.map((link) => byId.get(link.to)).filter((target) => target !== void 0 && target.lifecycle !== "expired").slice(0, 8).map((target) => itemOf(target, now, bank.policy, {
		score: target.importance * target.confidence,
		rrfScore: 0,
		channels: ["graph"],
		freshness: memoryFreshness(target, now, bank.policy),
		includeLinks: false
	}));
	return {
		action: "drill",
		bank: buildMemoryBankStatus(bank, now),
		note: itemOf(note, now, bank.policy, {
			score: note.importance * note.confidence,
			rrfScore: 0,
			channels: ["drill"],
			freshness: memoryFreshness(note, now, bank.policy),
			includeLinks: true
		}),
		evidence: [...note.evidence],
		links,
		neighbors,
		checkpoint: buildMemoryCheckpoint(bank, now),
		generatedAt: now
	};
}
/** Hindsight reflect：基于召回证据形成/强化观点网络，支持行为配置（1-5）与偏置强度。 */
function reflectMemory(bank, query, profileInput, sessionHash, now = Date.now()) {
	const profile = {
		skepticism: clamp(Math.round(profileInput?.skepticism ?? DEFAULT_REFLECT_PROFILE.skepticism), 1, 5),
		literalism: clamp(Math.round(profileInput?.literalism ?? DEFAULT_REFLECT_PROFILE.literalism), 1, 5),
		empathy: clamp(Math.round(profileInput?.empathy ?? DEFAULT_REFLECT_PROFILE.empathy), 1, 5),
		biasStrength: clamp(profileInput?.biasStrength ?? DEFAULT_REFLECT_PROFILE.biasStrength, 0, 1)
	};
	const cleanQuery = normalizeSpace(query);
	const items = recallMemory(bank, {
		query: cleanQuery,
		tokenBudget: 1400,
		limit: 10,
		now
	}).items;
	const queryTokens = new Set(tokenizeContextText(cleanQuery));
	const support = items.slice(0, 6);
	const contradictingNotes = bank.notes.filter((note) => (note.invalidAt !== void 0 || note.supersededBy.length > 0) && note.kind !== "question").map((note) => ({
		note,
		sim: cosine(embedText(cleanQuery), embeddingForNote(note))
	})).filter((entry) => entry.sim >= .3).sort((a, b) => b.sim - a.sim).slice(0, 3).map((entry) => entry.note);
	let confidence = clamp01(.35 + .45 * (items.length === 0 ? .2 : clamp01(items.reduce((sum, item, index) => sum + item.confidence * item.score * (1 / (1 + index * .35)), 0) / Math.max(.2, items.reduce((sum, item, index) => sum + item.score * (1 / (1 + index * .35)), 0)))) + Math.min(.12, items.length * .02));
	confidence -= (profile.skepticism - 3) * .07;
	confidence += (profile.literalism - 3) * .025;
	confidence -= contradictingNotes.length * .06;
	if (profile.empathy >= 4) confidence += .015;
	confidence = clamp01(.5 + (confidence - .5) * (.35 + .65 * profile.biasStrength));
	confidence = clamp(confidence, .05, .95);
	const topFacts = support.map((item) => `${item.summary}${item.network === "opinion" ? " [prior-belief]" : ""}`);
	const tonePrefix = profile.skepticism >= 4 ? "Cautious assessment" : profile.empathy >= 4 ? "Context-aware assessment" : profile.literalism >= 4 ? "Evidence-grounded assessment" : "Assessment";
	const goalItem = support.find((item) => item.kind === "goal");
	let statement;
	if (items.length === 0) statement = `${tonePrefix}: no stored evidence matches "${clip$1(cleanQuery, 120)}" yet.`;
	else {
		const evidenceText = topFacts.slice(0, profile.literalism >= 4 ? 4 : 3).join("; ");
		const goalText = profile.empathy >= 4 && goalItem !== void 0 ? ` User goal considered: ${clip$1(goalItem.summary, 100)}.` : "";
		statement = `${tonePrefix} (confidence ${(confidence * 100).toFixed(0)}%): ${evidenceText}.${goalText}`;
	}
	statement = clip$1(statement, 1200);
	const statementVec = embedText(statement);
	const queryKey = sha1(cleanQuery.toLowerCase()).slice(0, 12);
	const existing = bank.notes.find((note) => note.network === "opinion" && note.supersededBy.length === 0 && (note.attributes?.queryKey === queryKey || cosine(statementVec, embeddingForNote(note)) >= .62));
	let opinion;
	let reinforced = false;
	if (existing !== void 0) {
		reinforced = true;
		const delta = confidence - existing.confidence;
		existing.confidence = clamp01(existing.confidence + .35 * delta);
		existing.content = statement;
		existing.summary = clip$1(statement, 180);
		existing.context = `opinion · topics: ${[...queryTokens].slice(0, 4).join(", ")}`;
		existing.updatedAt = now;
		existing.lastAccessedAt = now;
		existing.evolutions += 1;
		existing.accessCount += 1;
		existing.keywords = [.../* @__PURE__ */ new Set([...existing.keywords, ...extractKeywords(cleanQuery)])].slice(0, 8);
		existing.tags = [.../* @__PURE__ */ new Set([
			...existing.tags,
			"opinion",
			"reflect"
		])].slice(0, 10);
		existing.evidence.push({
			episodeId: `reflect_${sha1(`${existing.id}:${now}:${statement}`).slice(0, 10)}`,
			at: now,
			quote: clip$1(`reflect(${cleanQuery}): ${statement}`, 600),
			source: "context"
		});
		if (existing.evidence.length > MAX_EVIDENCE_PER_NOTE) existing.evidence.splice(0, existing.evidence.length - MAX_EVIDENCE_PER_NOTE);
		if (existing.lifecycle === "archived") existing.lifecycle = "warm";
		opinion = existing;
	} else {
		const episode = createEpisode(bank, sessionHash, `reflect: ${cleanQuery}\n${statement}`, "context", now);
		opinion = {
			id: `mo_${sha1(`${bank.bankId}:opinion:${queryKey}:${now}`).slice(0, 12)}`,
			bankId: bank.bankId,
			network: "opinion",
			kind: "summary",
			content: statement,
			summary: clip$1(statement, 180),
			keywords: [.../* @__PURE__ */ new Set([...extractKeywords(cleanQuery), ...extractKeywords(statement)])].slice(0, 8),
			tags: [
				"opinion",
				"reflect",
				"summary"
			],
			context: `opinion · topics: ${[...queryTokens].slice(0, 4).join(", ")}`,
			createdAt: now,
			updatedAt: now,
			mentionedAt: now,
			validFrom: now,
			lastAccessedAt: now,
			accessCount: 1,
			importance: .58,
			confidence,
			pinned: false,
			lifecycle: "active",
			origin: "context",
			sourceSessionHash: sessionHash,
			sourceSeqs: [],
			entities: extractEntities(statement),
			links: [],
			evidence: [{
				episodeId: episode.id,
				at: now,
				quote: clip$1(`reflect(${cleanQuery}): ${statement}`, 600),
				source: "context"
			}],
			supersedes: [],
			supersededBy: [],
			evolutions: 0,
			attributes: {
				queryKey,
				reflectCount: 1,
				skepticism: profile.skepticism,
				literalism: profile.literalism,
				empathy: profile.empathy,
				biasStrength: profile.biasStrength
			}
		};
		bank.notes.push(opinion);
		episode.noteIds.push(opinion.id);
	}
	for (const item of support) {
		const sourceNote = bank.notes.find((note) => note.id === item.id);
		if (sourceNote === void 0) continue;
		addLink(opinion, {
			to: item.id,
			type: item.network === "world" ? "entity" : "semantic",
			weight: round(clamp01(item.score), 3),
			createdAt: now,
			reason: "reflect-support"
		});
		addReciprocalLink(bank, opinion, item.id, "semantic", .35, "opinion-evidence", now);
		if (sourceNote.network !== "opinion") sourceNote.updatedAt = Math.max(sourceNote.updatedAt, now);
	}
	for (const oldNote of contradictingNotes) addLink(opinion, {
		to: oldNote.id,
		type: "causal",
		weight: .5,
		createdAt: now,
		reason: "reflect-contradiction"
	});
	bank.updatedAt = now;
	return {
		action: "reflect",
		bank: buildMemoryBankStatus(bank, now),
		query: cleanQuery,
		statement,
		confidence: round(confidence, 3),
		profile,
		opinionId: opinion.id,
		reinforced,
		supporting: support.map((item) => item.summary),
		contradicting: contradictingNotes.map((note) => note.summary),
		items,
		checkpoint: buildMemoryCheckpoint(bank, now),
		generatedAt: now
	};
}
function lifecycleCounts(bank) {
	const counts = {
		active: 0,
		warm: 0,
		archived: 0,
		expired: 0,
		tokens: 0
	};
	for (const note of bank.notes) {
		counts[note.lifecycle] += 1;
		if (note.lifecycle === "active" || note.lifecycle === "warm") counts.tokens += estimateMemoryTokens(note.content);
	}
	return counts;
}
/** 判断是否应触发自动维护/压缩（容量压力、陈旧压力或显式 force）。 */
function shouldAutoCompact(bank, now = Date.now(), force = false) {
	const activeWarm = bank.notes.filter((note) => note.lifecycle === "active" || note.lifecycle === "warm");
	const last = bank.maintenance.lastMaintenanceAt;
	if (!force && last !== void 0 && now - last < bank.policy.maintenanceIntervalMs) return {
		triggered: false,
		reason: "recently-maintained"
	};
	const capacityThreshold = Math.max(bank.policy.autoCompactMinNotes, Math.floor(bank.policy.capacity * bank.policy.autoCompactRatio));
	if (activeWarm.length >= capacityThreshold) return {
		triggered: true,
		reason: "capacity-pressure"
	};
	const stale = activeWarm.filter((note) => !note.pinned && memoryFreshness(note, now, bank.policy) < bank.policy.freshnessThreshold).length;
	const staleRatio = activeWarm.length === 0 ? 0 : stale / activeWarm.length;
	if (activeWarm.length >= 20 && staleRatio >= .35) return {
		triggered: true,
		reason: "stale-pressure"
	};
	if (force) return {
		triggered: true,
		reason: "forced"
	};
	return {
		triggered: false,
		reason: "below-threshold"
	};
}
function mergeNotesInto(survivor, duplicate, now) {
	survivor.importance = Math.max(survivor.importance, duplicate.importance);
	survivor.confidence = clamp01(Math.max(survivor.confidence, duplicate.confidence) + .01);
	survivor.accessCount += duplicate.accessCount;
	survivor.lastAccessedAt = Math.max(survivor.lastAccessedAt, duplicate.lastAccessedAt);
	survivor.createdAt = Math.min(survivor.createdAt, duplicate.createdAt);
	survivor.updatedAt = now;
	survivor.keywords = [.../* @__PURE__ */ new Set([...survivor.keywords, ...duplicate.keywords])].slice(0, 10);
	survivor.tags = [.../* @__PURE__ */ new Set([...survivor.tags, ...duplicate.tags])].slice(0, 12);
	survivor.entities = [.../* @__PURE__ */ new Set([...survivor.entities, ...duplicate.entities])].slice(0, 12);
	for (const seq of duplicate.sourceSeqs) if (!survivor.sourceSeqs.includes(seq)) survivor.sourceSeqs.push(seq);
	for (const item of duplicate.evidence) mergeEvidence(survivor, item);
	for (const link of duplicate.links) {
		if (link.to === survivor.id) continue;
		addLink(survivor, link);
	}
	if (!duplicate.supersededBy.includes(survivor.id)) duplicate.supersededBy.push(survivor.id);
	if (!survivor.supersedes.includes(duplicate.id)) survivor.supersedes.push(duplicate.id);
	duplicate.links.push({
		to: survivor.id,
		type: "semantic",
		weight: .9,
		createdAt: now,
		reason: "merged-duplicate"
	});
	duplicate.lifecycle = "archived";
	duplicate.updatedAt = now;
	duplicate.invalidAt = duplicate.invalidAt ?? now;
}
function findDuplicateClusters(bank) {
	const active = bank.notes.filter((note) => (note.lifecycle === "active" || note.lifecycle === "warm") && note.supersededBy.length === 0 && note.network !== "opinion");
	const clusters = [];
	const consumed = /* @__PURE__ */ new Set();
	const exact = /* @__PURE__ */ new Map();
	for (const note of active) {
		const key = `${note.kind}\u0000${noteFingerprint(note)}`;
		const list = exact.get(key) ?? [];
		list.push(note);
		exact.set(key, list);
	}
	for (const list of exact.values()) {
		if (list.length < 2) continue;
		const sorted = [...list].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.confidence - a.confidence || b.updatedAt - a.updatedAt);
		const survivor = sorted[0];
		const duplicates = sorted.slice(1);
		clusters.push({
			survivor,
			duplicates,
			similarity: 1
		});
		consumed.add(survivor.id);
		for (const note of duplicates) consumed.add(note.id);
	}
	const buckets = /* @__PURE__ */ new Map();
	for (const note of active) {
		if (consumed.has(note.id)) continue;
		const keys = [
			note.entities[0],
			note.keywords[0],
			note.keywords[1]
		].filter((key) => typeof key === "string" && key.length > 1);
		for (const key of new Set(keys)) {
			const bucketKey = `${note.kind}\u0000${key}`;
			const list = buckets.get(bucketKey) ?? [];
			list.push(note);
			buckets.set(bucketKey, list);
		}
	}
	for (const list of buckets.values()) {
		if (list.length < 2) continue;
		const limited = list.slice(0, 80);
		for (let i = 0; i < limited.length; i++) {
			const left = limited[i];
			if (consumed.has(left.id)) continue;
			let best;
			const leftVec = embeddingForNote(left);
			for (let j = i + 1; j < limited.length; j++) {
				const right = limited[j];
				if (consumed.has(right.id) || right.lifecycle === "expired") continue;
				const similarity = cosine(leftVec, embeddingForNote(right));
				if (similarity >= .9 && (best === void 0 || similarity > best.sim)) best = {
					note: right,
					sim: similarity
				};
			}
			if (best === void 0) continue;
			const pair = [left, best.note].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.confidence - a.confidence || b.updatedAt - a.updatedAt);
			const survivor = pair[0];
			const duplicate = pair[1];
			clusters.push({
				survivor,
				duplicates: [duplicate],
				similarity: best.sim
			});
			consumed.add(survivor.id);
			consumed.add(duplicate.id);
		}
	}
	return clusters;
}
function consolidateObservations(bank, now) {
	const sources = bank.notes.filter((note) => note.lifecycle === "active" && note.network !== "observation" && note.network !== "opinion" && note.supersededBy.length === 0);
	const groups = /* @__PURE__ */ new Map();
	for (const note of sources) {
		const keys = [...note.entities.slice(0, 2).map((entity) => `entity:${entity}`), ...note.tags.filter((tag) => ![
			"world",
			"experience",
			"goal",
			"decision",
			"constraint",
			"event",
			"fact",
			"artifact"
		].includes(tag)).slice(0, 2).map((tag) => `tag:${tag}`)];
		for (const key of new Set(keys)) {
			const list = groups.get(key) ?? [];
			list.push(note);
			groups.set(key, list);
		}
	}
	const rankedGroups = [...groups.entries()].filter(([, notes]) => notes.length >= 3).map(([key, notes]) => {
		return {
			key,
			items: [...new Map(notes.map((note) => [note.id, note])).values()].sort((a, b) => b.importance - a.importance || b.updatedAt - a.updatedAt).slice(0, 6)
		};
	}).sort((a, b) => b.items.length - a.items.length || a.key.localeCompare(b.key)).slice(0, 8);
	let created = 0;
	let updated = 0;
	for (const group of rankedGroups) {
		const existing = bank.notes.find((note) => note.network === "observation" && note.attributes?.groupKey === group.key && note.lifecycle !== "expired" && note.supersededBy.length === 0);
		const memberIds = group.items.map((item) => item.id);
		const contentClipped = clip$1(`Consolidated observation for ${group.key.replace(/^(entity|tag):/u, "")}: ${group.items.map((item) => clip$1(item.summary, 120)).join(" · ")}`, 700);
		if (existing !== void 0) {
			if (existing.content === contentClipped && existing.keywords.length > 0) continue;
			existing.content = contentClipped;
			existing.summary = clip$1(contentClipped, 180);
			existing.updatedAt = now;
			existing.updatedAt = now;
			existing.confidence = clamp01(group.items.reduce((sum, item) => sum + item.confidence, 0) / group.items.length + .02);
			existing.keywords = [...new Set(group.items.flatMap((item) => item.keywords))].slice(0, 10);
			existing.tags = [.../* @__PURE__ */ new Set([
				"observation",
				"summary",
				group.key.split(":")[0] ?? "group"
			])].slice(0, 8);
			linkedObservation(bank, existing, memberIds, now);
			updated += 1;
		} else {
			const observation = {
				id: `mo_obs_${sha1(`${bank.bankId}:${group.key}`).slice(0, 12)}`,
				bankId: bank.bankId,
				network: "observation",
				kind: "summary",
				content: contentClipped,
				summary: clip$1(contentClipped, 180),
				keywords: [...new Set(group.items.flatMap((item) => item.keywords))].slice(0, 10),
				tags: [.../* @__PURE__ */ new Set([
					"observation",
					"summary",
					group.key.split(":")[0] ?? "group"
				])].slice(0, 8),
				context: `observation · group ${group.key} · ${group.items.length} facts`,
				createdAt: now,
				updatedAt: now,
				mentionedAt: now,
				validFrom: now,
				lastAccessedAt: now,
				accessCount: 0,
				importance: .62,
				confidence: clamp01(group.items.reduce((sum, item) => sum + item.confidence, 0) / group.items.length + .02),
				pinned: false,
				lifecycle: "active",
				origin: "consolidation",
				sourceSeqs: [...new Set(group.items.flatMap((item) => item.sourceSeqs))].slice(0, 20),
				entities: [...new Set(group.items.flatMap((item) => item.entities))].slice(0, 12),
				links: [],
				evidence: [],
				supersedes: [],
				supersededBy: [],
				evolutions: 0,
				attributes: {
					groupKey: group.key,
					memberCount: group.items.length,
					memberIds: memberIds.join(",")
				}
			};
			bank.notes.push(observation);
			linkedObservation(bank, observation, memberIds, now);
			created += 1;
		}
	}
	return {
		created,
		updated
	};
}
function linkedObservation(bank, observation, memberIds, now) {
	for (const memberId of memberIds.slice(0, 8)) {
		addLink(observation, {
			to: memberId,
			type: "semantic",
			weight: .7,
			createdAt: now,
			reason: "observation-member"
		});
		addReciprocalLink(bank, observation, memberId, "semantic", .3, "member-observation", now);
	}
}
/** 维护/压缩：去重合并、观察合成、Weibull 归档与过期、容量裁剪。 */
function compactMemoryBank(bank, options = {}) {
	const now = options.now ?? Date.now();
	const started = performance.now();
	const before = lifecycleCounts(bank);
	const gate = shouldAutoCompact(bank, now, options.force === true);
	if (!gate.triggered) return {
		triggered: false,
		reason: gate.reason,
		mergedDuplicates: 0,
		observationsCreated: 0,
		observationsUpdated: 0,
		archived: 0,
		expired: 0,
		capacityTrimmed: 0,
		autoCompacted: false,
		durationMs: round(performance.now() - started, 2),
		before,
		after: before
	};
	let mergedDuplicates = 0;
	let archived = 0;
	let expired = 0;
	let capacityTrimmed = 0;
	const clusters = findDuplicateClusters(bank);
	for (const cluster of clusters) for (const duplicate of cluster.duplicates) {
		if (duplicate.id === cluster.survivor.id) continue;
		mergeNotesInto(cluster.survivor, duplicate, now);
		mergedDuplicates += 1;
	}
	const observations = consolidateObservations(bank, now);
	for (const note of bank.notes) {
		if (note.lifecycle === "expired") continue;
		const freshness = memoryFreshness(note, now, bank.policy);
		if (note.lifecycle === "active" && freshness < bank.policy.freshnessThreshold && !note.pinned) note.lifecycle = "warm";
		else if (note.lifecycle === "warm" && freshness < bank.policy.freshnessThreshold && !note.pinned) {
			note.lifecycle = "archived";
			archived += 1;
		} else if (note.lifecycle === "archived" && freshness < bank.policy.expireThreshold && !note.pinned && note.confidence < .8 && note.importance < .85 && now - note.updatedAt > bank.policy.decayEtaHours * MS_HOUR * 1.5) {
			note.lifecycle = "expired";
			note.expiredAt = now;
			expired += 1;
		}
	}
	let activeWarm = bank.notes.filter((note) => note.lifecycle === "active" || note.lifecycle === "warm");
	if (activeWarm.length > bank.policy.capacity) {
		const keepPriority = (note) => (note.pinned ? 10 : 0) + (note.kind === "constraint" || note.kind === "goal" ? 3 : note.kind === "decision" ? 2 : 0) + note.importance * 2 + note.confidence + memoryFreshness(note, now, bank.policy) * 2;
		const ordered = [...activeWarm].sort((a, b) => keepPriority(b) - keepPriority(a) || b.updatedAt - a.updatedAt);
		for (const note of ordered.slice(bank.policy.capacity)) {
			if (note.pinned) continue;
			note.lifecycle = "archived";
			note.updatedAt = now;
			archived += 1;
			capacityTrimmed += 1;
		}
		activeWarm = bank.notes.filter((note) => note.lifecycle === "active" || note.lifecycle === "warm");
		if (activeWarm.length > bank.policy.capacity * 1.25) {
			const removable = bank.notes.filter((note) => note.lifecycle === "archived" && !note.pinned && note.confidence < .7).sort((a, b) => a.updatedAt - b.updatedAt).slice(0, bank.notes.length - bank.policy.capacity);
			const removeIds = new Set(removable.map((note) => note.id));
			if (removeIds.size > 0) {
				bank.notes = bank.notes.filter((note) => !removeIds.has(note.id));
				for (const note of bank.notes) note.links = note.links.filter((link) => !removeIds.has(link.to));
				capacityTrimmed += removeIds.size;
			}
		}
	}
	const validIds = new Set(bank.notes.map((note) => note.id));
	for (const note of bank.notes) note.links = note.links.filter((link) => link.to !== note.id && validIds.has(link.to));
	const maintenance = bank.maintenance;
	maintenance.lastMaintenanceAt = now;
	if (mergedDuplicates > 0 || observations.created > 0 || observations.updated > 0 || archived > 0 || expired > 0 || capacityTrimmed > 0) {
		maintenance.lastCompactionAt = now;
		maintenance.totalCompacted += 1;
	}
	maintenance.totalMerged += mergedDuplicates;
	maintenance.totalArchived += archived;
	maintenance.totalExpired += expired;
	bank.updatedAt = now;
	const after = lifecycleCounts(bank);
	return {
		triggered: true,
		reason: options.reason ?? gate.reason,
		mergedDuplicates,
		observationsCreated: observations.created,
		observationsUpdated: observations.updated,
		archived,
		expired,
		capacityTrimmed,
		autoCompacted: options.auto === true,
		durationMs: round(performance.now() - started, 2),
		before,
		after
	};
}
function forgetMemoryNote(bank, memoryId) {
	const index = bank.notes.findIndex((note) => note.id === memoryId);
	if (index < 0) return {
		removed: false,
		linksCleaned: 0
	};
	const [removed] = bank.notes.splice(index, 1);
	if (removed === void 0) return {
		removed: false,
		linksCleaned: 0
	};
	let linksCleaned = 0;
	for (const note of bank.notes) {
		const before = note.links.length;
		note.links = note.links.filter((link) => link.to !== memoryId);
		linksCleaned += before - note.links.length;
		if (note.supersedes.includes(memoryId)) note.supersedes = note.supersedes.filter((id) => id !== memoryId);
		if (note.supersededBy.includes(memoryId)) note.supersededBy = note.supersededBy.filter((id) => id !== memoryId);
	}
	for (const episode of bank.episodes) episode.noteIds = episode.noteIds.filter((id) => id !== memoryId);
	bank.updatedAt = Date.now();
	return {
		removed: true,
		linksCleaned
	};
}
//#endregion
//#region src/integrations/metasteer-context/host/memoryStore.ts
const MAX_CACHED_BANKS = 32;
function defaultMemoryDirectory() {
	const configured = process.env.DSH_HOME?.trim();
	const dshHome = configured === void 0 || configured === "" ? join(homedir(), ".dsh") : configured;
	return join(dshHome, "yuyuan-host", "memory");
}
var MemoryBankStore = class {
	directory;
	banks = /* @__PURE__ */ new Map();
	queues = /* @__PURE__ */ new Map();
	constructor(options = {}) {
		this.directory = options.directory ?? defaultMemoryDirectory();
	}
	fileOf(bankId) {
		return join(this.directory, `${bankId}.json`);
	}
	async readFromDisk(bankId) {
		try {
			const raw = await readFile(this.fileOf(bankId), "utf8");
			return sanitizeLoadedBank(JSON.parse(raw), bankId);
		} catch (error) {
			if (error.code === "ENOENT") return void 0;
			try {
				await rename(this.fileOf(bankId), `${this.fileOf(bankId)}.corrupt-${Date.now()}`);
			} catch {}
			return;
		}
	}
	async writeToDisk(bank) {
		await mkdir(this.directory, {
			recursive: true,
			mode: 448
		});
		try {
			await chmod(this.directory, 448);
		} catch {}
		const target = this.fileOf(bank.bankId);
		const temp = join(this.directory, `.${bank.bankId}.${randomUUID()}.tmp`);
		await writeFile(temp, JSON.stringify(bank), {
			encoding: "utf8",
			mode: 384
		});
		await rename(temp, target);
		try {
			await chmod(target, 384);
		} catch {}
	}
	remember(bank) {
		this.banks.delete(bank.bankId);
		this.banks.set(bank.bankId, bank);
		while (this.banks.size > MAX_CACHED_BANKS) {
			const oldest = this.banks.keys().next().value;
			if (oldest === void 0) break;
			this.banks.delete(oldest);
		}
	}
	async loadBank(sessionId) {
		const { bankId, sessionHash } = memoryBankIdForSession(sessionId);
		const cached = this.banks.get(bankId);
		if (cached !== void 0) {
			this.remember(cached);
			return {
				bank: cached,
				sessionHash
			};
		}
		const loaded = await this.readFromDisk(bankId);
		const bank = loaded !== void 0 && loaded.bankId === bankId ? loaded : createEmptyMemoryBank(bankId);
		this.remember(bank);
		return {
			bank,
			sessionHash
		};
	}
	/** 按会话串行执行记忆库操作；写操作在回调完成后原子落盘。 */
	async withSession(sessionId, fn, options = {}) {
		const { bankId, sessionHash } = memoryBankIdForSession(sessionId);
		const run = (this.queues.get(bankId) ?? Promise.resolve()).catch(() => void 0).then(async () => {
			const { bank } = await this.loadBank(sessionId);
			const result = await fn(bank, {
				sessionHash,
				now: Date.now()
			});
			if (options.persist !== false) await this.writeToDisk(bank);
			return result;
		});
		const tracked = run.catch(() => void 0);
		this.queues.set(bankId, tracked);
		try {
			return await run;
		} finally {
			if (this.queues.get(bankId) === tracked) this.queues.delete(bankId);
		}
	}
	/** 只读状态（不创建磁盘文件）；供外部上下文智能接口附带记忆库健康快照。 */
	async statusOf(sessionId) {
		const { bankId } = memoryBankIdForSession(sessionId);
		const cached = this.banks.get(bankId);
		if (cached !== void 0) return buildMemoryBankStatus(cached, Date.now());
		const loaded = await this.readFromDisk(bankId);
		if (loaded !== void 0 && loaded.bankId === bankId) {
			this.remember(loaded);
			return buildMemoryBankStatus(loaded, Date.now());
		}
		return buildMemoryBankStatus(createEmptyMemoryBank(bankId), Date.now());
	}
	async ingestSnapshot(sessionId, snapshot) {
		return this.withSession(sessionId, (bank, { sessionHash, now }) => {
			const report = ingestSnapshotIntoBank(bank, snapshot, sessionHash, now);
			return this.finishRetain(bank, report, now);
		});
	}
	async retainText(sessionId, input) {
		return this.withSession(sessionId, (bank, { sessionHash, now }) => {
			const report = retainTextIntoBank(bank, input, sessionHash, now);
			return this.finishRetain(bank, report, now);
		});
	}
	finishRetain(bank, report, now) {
		let compaction;
		const gate = shouldAutoCompact(bank, now, false);
		if (gate.triggered) compaction = compactMemoryBank(bank, {
			now,
			auto: true,
			reason: gate.reason
		});
		return {
			action: "retain",
			bank: buildMemoryBankStatus(bank, now),
			report,
			...compaction !== void 0 ? { compaction } : {},
			checkpoint: buildMemoryCheckpoint(bank, now),
			generatedAt: now
		};
	}
	async recall(sessionId, options) {
		return this.withSession(sessionId, (bank, { now }) => recallMemory(bank, {
			...options,
			now
		}));
	}
	async peek(sessionId, options) {
		return this.withSession(sessionId, (bank, { now }) => peekMemory(bank, options.query, now, options.limit ?? 12), { persist: false });
	}
	async drill(sessionId, memoryId) {
		return this.withSession(sessionId, (bank, { now }) => drillMemory(bank, memoryId, now));
	}
	async reflect(sessionId, query, profile) {
		return this.withSession(sessionId, (bank, { sessionHash, now }) => reflectMemory(bank, query, profile, sessionHash, now));
	}
	async compact(sessionId, force = true) {
		return this.withSession(sessionId, (bank, { now }) => {
			const report = compactMemoryBank(bank, {
				now,
				force,
				auto: false
			});
			return {
				action: "compact",
				bank: buildMemoryBankStatus(bank, now),
				report,
				checkpoint: buildMemoryCheckpoint(bank, now),
				generatedAt: now
			};
		});
	}
	async forget(sessionId, memoryId) {
		return this.withSession(sessionId, (bank, { now }) => {
			const outcome = forgetMemoryNote(bank, memoryId);
			return {
				action: "forget",
				bank: buildMemoryBankStatus(bank, now),
				memoryId,
				removed: outcome.removed,
				linksCleaned: outcome.linksCleaned,
				checkpoint: buildMemoryCheckpoint(bank, now),
				generatedAt: now
			};
		});
	}
	async status(sessionId) {
		const bankStatus = await this.statusOf(sessionId);
		return {
			action: "status",
			bank: bankStatus,
			checkpoint: bankStatus.checkpoint,
			generatedAt: Date.now()
		};
	}
};
let sharedStore;
function sharedMemoryBankStore() {
	if (sharedStore === void 0) sharedStore = new MemoryBankStore();
	return sharedStore;
}
//#endregion
//#region src/integrations/metasteer-context/host/memoryRoute.ts
const MEMORY_ROUTE = "/api/metasteer-context/memory";
const MEMORY_NETWORKS = [
	"world",
	"experience",
	"observation",
	"opinion"
];
function reply$1(value) {
	return Response.json(value, { headers: { "cache-control": "no-store" } });
}
function failure$1(code, message) {
	return reply$1({
		ok: false,
		value: null,
		error: {
			code,
			message
		}
	});
}
function optionalString(value) {
	return typeof value === "string" && value.trim() !== "" ? value.trim() : void 0;
}
function optionalNumber(value, min, max) {
	if (typeof value !== "number" || !Number.isFinite(value)) return void 0;
	return Math.max(min, Math.min(max, value));
}
function cleanStringArray(value, maxItems, maxLength) {
	if (!Array.isArray(value)) return void 0;
	const result = value.filter((item) => typeof item === "string").map((item) => item.trim()).filter((item) => item !== "" && item.length <= maxLength);
	return result.length > 0 ? [...new Set(result)].slice(0, maxItems) : void 0;
}
function parseReflectProfile(value) {
	if (value === null || typeof value !== "object") return void 0;
	const record = value;
	const profile = {};
	const skepticism = optionalNumber(record.skepticism, 1, 5);
	const literalism = optionalNumber(record.literalism, 1, 5);
	const empathy = optionalNumber(record.empathy, 1, 5);
	const biasStrength = optionalNumber(record.biasStrength, 0, 1);
	if (skepticism !== void 0) profile.skepticism = skepticism;
	if (literalism !== void 0) profile.literalism = literalism;
	if (empathy !== void 0) profile.empathy = empathy;
	if (biasStrength !== void 0) profile.biasStrength = biasStrength;
	return Object.keys(profile).length > 0 ? profile : void 0;
}
function watchMemoryChannel(ctx, bounds, shadow, store = sharedMemoryBankStore()) {
	ctx.inject(["connection", "sessions"], (c) => {
		const handler = async (request) => {
			let body;
			try {
				body = await request.json();
			} catch {
				return failure$1("metasteer-context/bad-request", "body is not JSON");
			}
			const record = body !== null && typeof body === "object" ? body : {};
			const sessionId = optionalString(record.sessionId);
			if (sessionId === void 0) return failure$1("metasteer-context/bad-request", "missing sessionId");
			const actionRaw = optionalString(record.action);
			const query = optionalString(record.query);
			const explicitText = optionalString(record.text);
			const action = actionRaw ?? (explicitText !== void 0 ? "retain" : query !== void 0 ? "recall" : "status");
			try {
				switch (action) {
					case "status": return reply$1({
						ok: true,
						value: await store.status(sessionId)
					});
					case "checkpoint": {
						const status = await store.status(sessionId);
						return reply$1({
							ok: true,
							value: {
								action: "checkpoint",
								bank: status.bank,
								checkpoint: status.checkpoint,
								generatedAt: Date.now()
							}
						});
					}
					case "retain":
					case "ingest": {
						if (explicitText !== void 0) {
							const tags = cleanStringArray(record.tags, 10, 40);
							const importance = optionalNumber(record.importance, 0, 1);
							const networkRaw = optionalString(record.network);
							const network = networkRaw !== void 0 && MEMORY_NETWORKS.includes(networkRaw) ? networkRaw : void 0;
							return reply$1({
								ok: true,
								value: await store.retainText(sessionId, {
									text: explicitText,
									...tags !== void 0 ? { tags } : {},
									...importance !== void 0 ? { importance } : {},
									...typeof record.pinned === "boolean" ? { pinned: record.pinned } : {},
									...network !== void 0 ? { network } : {}
								})
							});
						}
						if (action === "retain" && record.ingest !== true) {}
						const state = await shadow.stateOf(sessionId);
						if (state === null) return reply$1({
							ok: true,
							value: null
						});
						const snapshot = buildTimelineView(state, bounds);
						return reply$1({
							ok: true,
							value: await store.ingestSnapshot(sessionId, snapshot)
						});
					}
					case "recall": {
						const tokenBudget = optionalNumber(record.tokenBudget, 48, 8e3);
						const limit = optionalNumber(record.limit, 1, 64);
						return reply$1({
							ok: true,
							value: await store.recall(sessionId, {
								...query !== void 0 ? { query } : {},
								...tokenBudget !== void 0 ? { tokenBudget } : {},
								...limit !== void 0 ? { limit } : {}
							})
						});
					}
					case "reflect": {
						if (query === void 0) return failure$1("metasteer-context/bad-request", "reflect requires query");
						const profile = parseReflectProfile(record.profile);
						return reply$1({
							ok: true,
							value: await store.reflect(sessionId, query, profile)
						});
					}
					case "peek": {
						const limit = optionalNumber(record.limit, 1, 64);
						return reply$1({
							ok: true,
							value: await store.peek(sessionId, {
								...query !== void 0 ? { query } : {},
								...limit !== void 0 ? { limit } : {}
							})
						});
					}
					case "drill": {
						const memoryId = optionalString(record.memoryId);
						if (memoryId === void 0) return failure$1("metasteer-context/bad-request", "drill requires memoryId");
						const value = await store.drill(sessionId, memoryId);
						if (value === void 0) return failure$1("metasteer-context/memory-not-found", "memory note not found");
						return reply$1({
							ok: true,
							value
						});
					}
					case "compact": {
						const force = record.force !== false;
						return reply$1({
							ok: true,
							value: await store.compact(sessionId, force)
						});
					}
					case "forget": {
						const memoryId = optionalString(record.memoryId);
						if (memoryId === void 0) return failure$1("metasteer-context/bad-request", "forget requires memoryId");
						return reply$1({
							ok: true,
							value: await store.forget(sessionId, memoryId)
						});
					}
					default: return failure$1("metasteer-context/bad-request", `unsupported memory action: ${action}`);
				}
			} catch (err) {
				return failure$1("gateway/internal", err instanceof Error ? err.message : String(err));
			}
		};
		registerPostRoute(c, c.get("connection"), MEMORY_ROUTE, handler, "metasteer-context: memory bank route");
	});
}
//#endregion
//#region src/integrations/metasteer-context/shared/version.ts
const BASELINE_DSH_VERSION = "0.2.0-rc.2";
function channelRank(channel) {
	return channel === "rc" ? 3 : channel === "beta" ? 2 : 1;
}
const RELEASE_RANK = 4;
function parseVersion(version) {
	const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-(alpha|beta|rc)(?:\.(\d+))?)?(?:\+[0-9a-z.-]+)?$/i.exec(version.trim());
	if (match === null) return null;
	const channel = match[4]?.toLowerCase();
	return {
		major: Number(match[1]),
		minor: Number(match[2]),
		patch: Number(match[3]),
		rank: channel === void 0 ? RELEASE_RANK : channelRank(channel),
		serial: match[5] ? Number(match[5]) : 0
	};
}
function compareParsed(a, b) {
	if (a.major !== b.major) return a.major - b.major;
	if (a.minor !== b.minor) return a.minor - b.minor;
	if (a.patch !== b.patch) return a.patch - b.patch;
	if (a.rank !== b.rank) return a.rank - b.rank;
	return a.serial - b.serial;
}
function meetsBaseline(version, baseline = BASELINE_DSH_VERSION) {
	const v = parseVersion(version);
	const b = parseVersion(baseline);
	if (v === null || b === null) return true;
	return compareParsed(v, b) >= 0;
}
//#endregion
//#region src/integrations/metasteer-context/host/headers.ts
const HEADERS_MAX = 50;
const storedToolSchema = z$1.object({
	name: z$1.string(),
	tokens: z$1.number().int().nonnegative(),
	description: z$1.string().optional(),
	plugin: z$1.string().optional(),
	schema: z$1.unknown().optional()
}).strict();
const storedEpochSchema = z$1.object({
	seq: z$1.number(),
	time: z$1.number(),
	system: z$1.string().optional(),
	systemTokens: z$1.number().int().nonnegative().optional(),
	tools: z$1.array(storedToolSchema)
}).strict();
const contextHeadersStateSchema = z$1.object({ headers: z$1.array(storedEpochSchema) }).strict();
const headerToolWireSchema = z$1.object({
	name: z$1.string(),
	tokens: z$1.number().int().nonnegative(),
	plugin: z$1.string().optional()
}).strict();
const contextHeadersSchema = z$1.object({ headers: z$1.array(z$1.object({
	seq: z$1.number(),
	time: z$1.number(),
	systemTokens: z$1.number().int().nonnegative().optional(),
	tools: z$1.array(headerToolWireSchema)
}).strict()) }).strict();
function recordOf$1(event) {
	if (event.type !== "request/header") return null;
	const rawHeader = event.data?.header;
	if (rawHeader === null || rawHeader === void 0 || typeof rawHeader !== "object") return null;
	const header = rawHeader;
	const tools = Array.isArray(header.tools) ? header.tools : [];
	return {
		seq: event.seq,
		time: event.time,
		tools: tools.map((t) => {
			const tool = t !== null && typeof t === "object" ? t : {};
			const entry = {
				name: typeof tool.name === "string" ? tool.name : "?",
				tokens: estimateToolSchema(t)
			};
			if (typeof tool.plugin === "string" && tool.plugin !== "") entry.plugin = tool.plugin;
			return entry;
		})
	};
}
function createContextHeadersDefinition(resolve) {
	const view = (state) => ({ headers: state.headers.map((h) => {
		const record = {
			seq: h.seq,
			time: h.time,
			tools: h.tools.map((t) => {
				const entry = {
					name: t.name,
					tokens: t.tokens
				};
				const plugin = t.plugin ?? (resolve !== void 0 ? resolve(t.name) : void 0);
				if (plugin !== void 0) entry.plugin = plugin;
				return entry;
			})
		};
		const systemTokens = h.systemTokens ?? (typeof h.system === "string" && h.system !== "" ? estimateSystemTokens(h.system) : void 0);
		if (systemTokens !== void 0) record.systemTokens = systemTokens;
		return record;
	}) });
	return {
		key: "metasteerContextHeaders",
		stateSchema: contextHeadersStateSchema,
		wire: {
			viewSchema: contextHeadersSchema,
			view
		},
		init: () => ({ headers: [] }),
		apply: (state, event) => {
			const record = recordOf$1(event);
			if (record === null) return state;
			const last = state.headers.at(-1);
			if (last !== void 0 && last.seq === record.seq) return state;
			const headers = [...state.headers, record];
			return { headers: headers.length > HEADERS_MAX ? headers.slice(-50) : headers };
		},
		stateVersion: 1
	};
}
//#endregion
//#region src/integrations/metasteer-context/host/fallback.ts
const fallbackStateSchema = z$1.object({});
function fallbackDefinition(key, wireSchema, value) {
	const view = () => value;
	return {
		key,
		stateSchema: fallbackStateSchema,
		init: () => ({}),
		apply: (state) => state,
		wire: {
			viewSchema: wireSchema,
			view
		},
		schema: wireSchema,
		view,
		stateVersion: 1
	};
}
function createFallbackTimelineDefinition(current) {
	return fallbackDefinition("metasteerContextTimeline", contextTimelineSchema, {
		ok: true,
		unsupported: {
			current,
			minimum: BASELINE_DSH_VERSION
		},
		current: {
			system: 0,
			tools: 0,
			user: 0,
			inject: 0,
			skill: 0,
			assistant: 0,
			tool: 0,
			total: 0
		},
		requests: [],
		events: [],
		nodes: [],
		droppedNodes: 0,
		archive: []
	});
}
function createFallbackHeadersDefinition() {
	return fallbackDefinition("metasteerContextHeaders", contextHeadersSchema, { headers: [] });
}
function createFallbackActivityDefinition() {
	return fallbackDefinition("metasteerContextActivity", contextActivitySchema, { days: {} });
}
//#endregion
//#region src/integrations/metasteer-context/host/fleet.ts
const FLEET_ROUTE = "/api/metasteer-context/fleet";
const MESSAGES_MAX = 80;
const MESSAGE_TEXT_MAX = 400;
const PROMPT_TEXT_MAX = 1600;
const REPLY_TEXT_MAX = 300;
function detailModeOf(body) {
	if (asRecord(body)?.full === true) return "full";
	return asRecord(body)?.history === true ? "history" : "preview";
}
function reply(value) {
	return Response.json(value, { headers: { "cache-control": "no-store" } });
}
function failure(code, message) {
	return reply({
		ok: false,
		error: {
			code,
			message
		}
	});
}
function asRecord(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
}
function textOfContent(content) {
	if (!Array.isArray(content)) return "";
	let out = "";
	for (const block of content) {
		const text = asRecord(block)?.text;
		if (typeof text === "string") out += text;
	}
	return out;
}
const REMINDER_PREFIX = /^\s*<system-reminder>[\s\S]*?<\/system-reminder>\s*/;
function clip(text, max) {
	return text.length > max ? {
		text: text.slice(0, max) + "…",
		cut: true
	} : {
		text,
		cut: false
	};
}
function descriptorOf(data) {
	const mode = data.mode;
	if (mode !== "one-shot" && mode !== "continuable") return null;
	const out = { mode };
	for (const key of [
		"label",
		"provider",
		"agentProvider",
		"agentModel",
		"agentReasoningEffort",
		"persona"
	]) {
		const value = data[key];
		if (typeof value === "string" && value !== "") out[key] = value;
	}
	return out;
}
const MAILBOX_PREFIX = /^Team message \S+ from ([^:]{1,64}):\s*/;
const RELAY_PREFIX = /^(?:Agent \S+ sent a message: |Team message from ([^:\n]{1,64}):\s*)/;
const CLOSING_HEAD = "Its closing message:";
const NO_CLOSING = "It left no closing message.";
const CLOSING_OMITTED = "It sent you a message just before finishing, so its closing message is omitted.";
const STRUCTURED_HEAD = "Structured result: ";
function jsonSpan(text) {
	const first = text[0];
	if (first !== "{" && first !== "[") return 0;
	let depth = 0;
	let quoted = false;
	let escaped = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (quoted) {
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === "\"") quoted = false;
			continue;
		}
		if (ch === "\"") quoted = true;
		else if (ch === "{" || ch === "[") depth++;
		else if (ch === "}" || ch === "]") {
			depth--;
			if (depth === 0) return i + 1;
		}
	}
	return text.length;
}
function settledFields(summary, text, max) {
	let clipped = false;
	const put = (value) => {
		const trimmed = value.trim();
		if (trimmed === "") return void 0;
		const cut = clip(trimmed, max);
		if (cut.cut) clipped = true;
		return cut.text;
	};
	const rest = text.slice(summary.length).trim();
	const structuredAt = rest.indexOf(STRUCTURED_HEAD);
	let before = structuredAt >= 0 ? rest.slice(0, structuredAt).trim() : rest;
	if (before === NO_CLOSING || before === CLOSING_OMITTED) before = "";
	else if (before.startsWith(CLOSING_HEAD)) before = before.slice(20).trim();
	let structured;
	let diagnostic;
	if (structuredAt >= 0) {
		const raw = rest.slice(structuredAt + 19).trim();
		const end = jsonSpan(raw);
		structured = put(end > 0 ? raw.slice(0, end) : raw);
		if (end > 0) diagnostic = put(raw.slice(end));
	}
	const summaryCut = clip(summary, max);
	if (summaryCut.cut) clipped = true;
	const report = put(before);
	const out = {
		summary: summaryCut.text,
		clipped
	};
	if (report !== void 0) out.report = report;
	if (structured !== void 0) out.structured = structured;
	if (diagnostic !== void 0) out.diagnostic = diagnostic;
	return out;
}
function messageOf(seq, time, data, max) {
	const source = asRecord(data.source);
	const kind = source?.kind;
	let message = null;
	if (kind === "agent-message" || kind === "team-message") {
		const raw = textOfContent(data.content);
		const prefix = kind === "team-message" ? MAILBOX_PREFIX : RELAY_PREFIX;
		const framed = prefix.exec(raw);
		const text = raw.replace(prefix, "");
		if (text.trim() === "") return null;
		message = {
			seq,
			time,
			kind: kind === "agent-message" ? "relay" : "mailbox",
			text
		};
		const from = kind === "agent-message" ? source?.senderSessionId : source?.senderId;
		if (typeof from === "string" && from !== "") message.from = from;
		const fromName = typeof source?.senderName === "string" && source.senderName !== "" ? source.senderName : framed?.[1];
		if (fromName !== void 0 && fromName !== "") message.fromName = fromName;
	} else if (kind === "subagent-settled") {
		const summary = typeof source?.summary === "string" ? source.summary.trim() : "";
		const content = textOfContent(data.content).trim();
		const text = summary !== "" && !content.startsWith(summary) ? summary : content !== "" ? content : summary;
		if (text.trim() === "") return null;
		message = {
			seq,
			time,
			kind: "settled",
			text
		};
		const from = source?.senderSessionId;
		if (typeof from === "string" && from !== "") message.from = from;
		if (summary !== "") {
			const fields = settledFields(summary, text, max);
			message.summary = fields.summary;
			if (fields.clipped) message.clipped = true;
			if (fields.report !== void 0) message.report = fields.report;
			if (fields.structured !== void 0) message.structured = fields.structured;
			if (fields.diagnostic !== void 0) message.diagnostic = fields.diagnostic;
		}
	}
	if (message === null) return null;
	const cut = clip(message.text, max);
	message.text = cut.text;
	if (cut.cut) message.clipped = true;
	return message;
}
function isPlainPrompt(source) {
	if (source === null) return true;
	return source.kind === "user";
}
function rosterMemberOf(data) {
	const member = asRecord(data.member);
	if (member === null) return null;
	if (typeof member.name !== "string" || member.name === "") return null;
	const out = {
		name: member.name,
		description: typeof member.description === "string" ? member.description : ""
	};
	if (typeof member.provider === "string" && member.provider !== "") out.provider = member.provider;
	if (member.context === "fresh" || member.context === "fork") out.context = member.context;
	return out;
}
function delegationOf(seq, data) {
	if (typeof data.childId !== "string" || data.childId === "") return null;
	if (typeof data.childCreatedAt !== "number" || !Number.isFinite(data.childCreatedAt)) return null;
	const mode = data.mode;
	if (mode !== "one-shot" && mode !== "continuable" && mode !== "external") return null;
	if (mode === "external" ? data.version !== 2 : data.version !== 0 && data.version !== 1) return null;
	if (mode === "continuable" && (typeof data.label !== "string" || data.label === "")) return null;
	return {
		seq,
		time: data.childCreatedAt,
		to: data.childId,
		mode,
		...typeof data.label === "string" && data.label !== "" ? { label: data.label } : {}
	};
}
function teamDelegationOf(seq, time, data) {
	const member = asRecord(data.member);
	if (member === null || member.phase !== "active") return null;
	if (typeof member.id !== "string" || member.id === "" || member.id === data.teamId) return null;
	return {
		seq,
		time,
		to: member.id,
		mode: "continuable",
		...typeof member.description === "string" && member.description !== "" ? { label: member.description } : {}
	};
}
function capsOf(mode) {
	if (mode === "full") return {
		promptMax: Number.POSITIVE_INFINITY,
		replyMax: Number.POSITIVE_INFINITY,
		messageMax: Number.POSITIVE_INFINITY,
		listMax: Number.POSITIVE_INFINITY
	};
	if (mode === "history") return {
		promptMax: PROMPT_TEXT_MAX,
		replyMax: REPLY_TEXT_MAX,
		messageMax: MESSAGE_TEXT_MAX,
		listMax: Number.POSITIVE_INFINITY
	};
	return {
		promptMax: PROMPT_TEXT_MAX,
		replyMax: REPLY_TEXT_MAX,
		messageMax: MESSAGE_TEXT_MAX,
		listMax: MESSAGES_MAX
	};
}
var FleetFold = class {
	caps;
	descriptor;
	initialPrompt;
	truncated = false;
	total = 0;
	messages = [];
	delegationAt = /* @__PURE__ */ new Map();
	roster = /* @__PURE__ */ new Map();
	lastReply = null;
	constructor(caps) {
		this.caps = caps;
	}
	apply(events, inheritedEventCount = 0) {
		for (const entry of events) this.applyEvent(entry, inheritedEventCount);
	}
	applyEvent(entry, inheritedEventCount) {
		const ev = asRecord(entry);
		if (ev === null) return;
		const type = ev.type;
		if (typeof type !== "string") return;
		const seq = typeof ev.seq === "number" && Number.isFinite(ev.seq) ? ev.seq : 0;
		const time = typeof ev.time === "number" && Number.isFinite(ev.time) ? ev.time : 0;
		const data = asRecord(ev.data);
		if (data === null) return;
		if ((type === "subagent/catalog" || type === "team/member") && seq < inheritedEventCount) return;
		if (type === "subagent/catalog") {
			const delegation = delegationOf(seq, data);
			if (delegation !== null) this.delegationAt.set(delegation.to, delegation);
			return;
		}
		if (type === "subagent/descriptor") {
			const next = descriptorOf(data);
			if (next !== null) this.descriptor = next;
			return;
		}
		if (type === "team/member") {
			const delegation = teamDelegationOf(seq, time, data);
			if (delegation !== null && !this.delegationAt.has(delegation.to)) this.delegationAt.set(delegation.to, delegation);
			const member = rosterMemberOf(data);
			if (member !== null) this.roster.set(member.name, member);
			return;
		}
		if (type === "assistant/message") {
			this.replyOf(seq, time, data);
			return;
		}
		if (type !== "user/message") return;
		const message = messageOf(seq, time, data, this.caps.messageMax);
		if (message !== null) {
			this.total += 1;
			this.insert(message);
			return;
		}
		if (this.initialPrompt !== void 0 || !isPlainPrompt(asRecord(data.source))) return;
		const text = textOfContent(data.content).replace(REMINDER_PREFIX, "");
		if (text.trim() === "") return;
		const cut = clip(text, this.caps.promptMax);
		this.initialPrompt = cut.text;
		if (cut.cut) this.truncated = true;
	}
	replyOf(seq, time, data) {
		const content = asRecord(data.message)?.content;
		if (!Array.isArray(content)) return;
		let text = "";
		for (const block of content) {
			const b = asRecord(block);
			if (b?.type === "text" && typeof b.text === "string") text += b.text;
		}
		if (text.trim() === "") return;
		const cut = clip(text, this.caps.replyMax);
		this.lastReply = {
			time,
			text: cut.text
		};
		if (cut.cut) this.truncated = true;
	}
	insert(message) {
		this.messages.push(message);
		if (this.messages.length > this.caps.listMax) {
			this.messages.shift();
			this.truncated = true;
		}
		if (message.clipped === true) this.truncated = true;
	}
	serve() {
		const messages = this.messages.slice().sort((a, b) => b.seq - a.seq);
		return {
			...this.descriptor !== void 0 ? { descriptor: this.descriptor } : {},
			...this.initialPrompt !== void 0 ? { initialPrompt: this.initialPrompt } : {},
			...this.lastReply !== null ? { lastReply: this.lastReply } : {},
			...this.roster.size > 0 ? { roster: [...this.roster.values()] } : {},
			...this.delegationAt.size > 0 ? { delegations: [...this.delegationAt.values()].sort((a, b) => a.seq - b.seq) } : {},
			messages,
			...this.total > messages.length ? { messagesTotal: this.total } : {},
			truncated: this.truncated
		};
	}
};
function fleetDetailOfEvents(events, mode = "preview", inheritedEventCount = 0) {
	const fold = new FleetFold(capsOf(mode));
	fold.apply(events, inheritedEventCount);
	return fold.serve();
}
const FOLD_CACHE_MAX = 8;
function revisionOf(observation) {
	const revision = observation?.revision;
	return typeof revision === "string" && revision !== "" ? revision : void 0;
}
function reusable(entry, live, revision, persistence, events, cursor) {
	if (live) {
		if (!entry.live || events.length < entry.count) return false;
		return entry.count === 0 || events[entry.count - 1]?.seq === entry.cursor;
	}
	return !entry.live && entry.revision === revision && entry.persistence === persistence && entry.cursor <= cursor;
}
function foldOf(cache, sessionId, events, live, revision, persistence, cursor, inheritedEventCount) {
	const entry = cache.get(sessionId);
	if (entry !== void 0 && reusable(entry, live, revision, persistence, events, cursor)) {
		const from = live ? entry.count : events.length;
		if (from < events.length) entry.fold.apply(events.slice(from), entry.inheritedEventCount);
		entry.count = events.length;
		entry.cursor = cursor;
		cache.delete(sessionId);
		cache.set(sessionId, entry);
		return entry.fold;
	}
	const fold = new FleetFold(capsOf("preview"));
	fold.apply(events, inheritedEventCount);
	if (!live && revision === void 0) return fold;
	cache.set(sessionId, {
		live,
		...revision !== void 0 ? { revision } : {},
		...persistence === void 0 ? {} : { persistence },
		cursor,
		count: events.length,
		inheritedEventCount,
		fold
	});
	for (const oldest of cache.keys()) {
		if (cache.size <= FOLD_CACHE_MAX) break;
		cache.delete(oldest);
	}
	return fold;
}
function watchFleetChannel(ctx, coldReads = makeColdReadGate()) {
	const cache = /* @__PURE__ */ new Map();
	ctx.inject(["connection"], (c) => {
		const handler = async (request) => {
			let sessionId;
			let mode = "preview";
			try {
				const body = await request.json();
				sessionId = asRecord(body)?.sessionId;
				mode = detailModeOf(body);
			} catch {
				return failure("metasteer-context/bad-request", "body is not JSON");
			}
			if (typeof sessionId !== "string" || sessionId === "") return failure("metasteer-context/bad-request", "missing sessionId");
			try {
				const query = ctx.get("sessionQuery");
				const observe = typeof query?.observeSession === "function" ? query.observeSession.bind(query) : void 0;
				if (observe === void 0) return reply({
					ok: true,
					value: null
				});
				const persistence = c.get("sessionPersistence");
				return reply({
					ok: true,
					value: await coldReads.admit(async () => {
						const observation = await observe(sessionId, { projectionMode: "none" });
						const events = observation?.events;
						if (!Array.isArray(events)) return null;
						const inheritedEventCount = typeof observation?.inheritedEventCount === "number" && Number.isFinite(observation.inheritedEventCount) ? Math.max(0, observation.inheritedEventCount) : 0;
						try {
							if (mode !== "preview") return fleetDetailOfEvents(events, mode, inheritedEventCount);
							const isLive = observation?.source === "live";
							return foldOf(cache, sessionId, events, isLive, isLive ? void 0 : revisionOf(observation), persistence, cursorOfEvents(events), inheritedEventCount).serve();
						} finally {
							const dispose = observation?.[Symbol.dispose];
							if (typeof dispose === "function") dispose.call(observation);
						}
					}) ?? null
				});
			} catch (err) {
				return failure("gateway/internal", err instanceof Error ? err.message : String(err));
			}
		};
		registerPostRoute(c, c.get("connection"), FLEET_ROUTE, handler, "metasteer-context: fleet route");
	});
}
function cursorOfEvents(events) {
	for (let i = events.length - 1; i >= 0; i--) {
		const seq = events[i]?.seq;
		if (typeof seq === "number" && Number.isFinite(seq)) return seq;
	}
	return -1;
}
//#endregion
//#region src/integrations/metasteer-context/host/overview.ts
const OVERVIEW_ROUTE = "/api/metasteer-context/overview";
const MAX_SESSIONS$1 = 100;
function headerOf$1(record) {
	const header = asRecord$1(asRecord$1(record)?.header);
	if (header === null) return null;
	if (typeof header.id !== "string" || header.id === "") return null;
	return header;
}
function watchOverviewChannel(ctx) {
	ctx.inject([
		"connection",
		"sessionQuery",
		"sessions"
	], (c) => {
		const query = c.get("sessionQuery");
		const sessions = c.get("sessions");
		if (typeof query?.listSessions !== "function") return;
		const getSession = typeof sessions?.get === "function" ? sessions.get.bind(sessions) : void 0;
		const projections = ctx.sessionProjections;
		const handler = async () => {
			try {
				const listed = await query.listSessions();
				if (!Array.isArray(listed)) return Response.json({
					ok: true,
					value: []
				}, { headers: { "cache-control": "no-store" } });
				const rows = [];
				for (const record of listed) {
					if (rows.length >= MAX_SESSIONS$1) break;
					const header = headerOf$1(record);
					if (header === null) continue;
					let turns = 0, steps = 0, tokens = 0;
					let cost = void 0;
					let running = false;
					if (getSession !== void 0) {
						const session = getSession(header.id);
						if (session !== void 0 && session !== null) {
							running = true;
							try {
								const state = projections.stateOf(session, "metasteerContextTimeline");
								if (state !== void 0) {
									const head = buildTimelineHead(state);
									turns = head.counts?.turns ?? 0;
									steps = head.counts?.steps ?? 0;
									tokens = head.current?.total ?? 0;
									cost = head.cost;
								}
							} catch {}
						}
					}
					rows.push({
						id: header.id,
						createdAt: header.createdAt,
						cwd: header.cwd,
						parentSession: header.parentSession,
						running,
						turns,
						steps,
						tokens,
						cost
					});
				}
				return Response.json({
					ok: true,
					value: rows
				}, { headers: { "cache-control": "no-store" } });
			} catch {
				return Response.json({
					ok: true,
					value: []
				}, { headers: { "cache-control": "no-store" } });
			}
		};
		registerPostRoute(c, c.get("connection"), OVERVIEW_ROUTE, handler, "metasteer-context: overview route");
	});
}
//#endregion
//#region src/integrations/metasteer-context/host/activityRoute.ts
const ACTIVITY_ROUTE = "/api/metasteer-context/activity";
const MAX_SESSIONS = 100;
function headerOf(record) {
	const header = asRecord$1(asRecord$1(record)?.header);
	if (header === null) return null;
	if (typeof header.id !== "string" || header.id === "") return null;
	return header;
}
function watchActivityRouteChannel(ctx) {
	ctx.inject([
		"connection",
		"sessionQuery",
		"sessions"
	], (c) => {
		const query = c.get("sessionQuery");
		const sessions = c.get("sessions");
		if (typeof query?.listSessions !== "function") return;
		const getSession = typeof sessions?.get === "function" ? sessions.get.bind(sessions) : void 0;
		const projections = ctx.sessionProjections;
		const handler = async () => {
			try {
				const listed = await query.listSessions();
				if (!Array.isArray(listed)) return Response.json({
					ok: true,
					value: { days: {} }
				}, { headers: { "cache-control": "no-store" } });
				const merged = {};
				let count = 0;
				for (const record of listed) {
					if (count >= MAX_SESSIONS) break;
					const header = headerOf(record);
					if (header === null) continue;
					count++;
					if (getSession === void 0) continue;
					const session = getSession(header.id);
					if (session === void 0 || session === null) continue;
					try {
						const state = projections.stateOf(session, "metasteerContextActivity");
						if (state === void 0) continue;
						const days = state.days;
						if (days === void 0 || typeof days !== "object") continue;
						for (const [dayKey, dayVal] of Object.entries(days)) {
							const d = asRecord$1(dayVal);
							if (d === null) continue;
							const existing = merged[dayKey] ?? {
								tokens: 0,
								requests: 0,
								turns: 0,
								toolCalls: 0
							};
							existing.tokens += typeof d.tokens === "number" ? d.tokens : 0;
							existing.requests += typeof d.requests === "number" ? d.requests : 0;
							existing.turns += typeof d.turns === "number" ? d.turns : 0;
							existing.toolCalls += typeof d.toolCalls === "number" ? d.toolCalls : 0;
							merged[dayKey] = existing;
						}
					} catch {}
				}
				return Response.json({
					ok: true,
					value: { days: merged }
				}, { headers: { "cache-control": "no-store" } });
			} catch {
				return Response.json({
					ok: true,
					value: { days: {} }
				}, { headers: { "cache-control": "no-store" } });
			}
		};
		registerPostRoute(c, c.get("connection"), ACTIVITY_ROUTE, handler, "metasteer-context: activity route");
	});
}
//#endregion
//#region src/integrations/metasteer-context/host/stepIdentity.ts
const MINTED_ID_PREFIX = "dshctx-";
function lacksId(message) {
	if (typeof message !== "object" || message === null) return false;
	const id = message.id;
	return typeof id !== "string" || id === "";
}
function identifiedMessages(messages) {
	let copy;
	for (const [index, message] of messages.entries()) {
		if (!lacksId(message)) {
			copy?.push(message);
			continue;
		}
		copy ??= messages.slice(0, index);
		copy.push({
			...message,
			id: MINTED_ID_PREFIX + randomUUID()
		});
	}
	return copy;
}
function watchStepIdentity(ctx) {
	ctx.on("agent/pre-step", async (_input, next) => {
		const decision = await next();
		try {
			if (decision.kind !== "enter" || !Array.isArray(decision.messages)) return decision;
			const identified = identifiedMessages(decision.messages);
			return identified === void 0 ? decision : {
				...decision,
				messages: identified
			};
		} catch {
			return decision;
		}
	}, { prepend: true });
}
//#endregion
//#region src/integrations/metasteer-context/host/skills.ts
const SKILLS_ROUTE = "/api/metasteer-context/skills";
const MAX_SKILLS = 500;
function stringOf(value) {
	return typeof value === "string" && value !== "" ? value : void 0;
}
async function disposeOf(resource) {
	if (resource === null || typeof resource !== "object" && typeof resource !== "function") return;
	try {
		const asyncDispose = resource[Symbol.asyncDispose];
		if (typeof asyncDispose === "function") {
			await asyncDispose.call(resource);
			return;
		}
		const syncDispose = resource[Symbol.dispose];
		if (typeof syncDispose === "function") syncDispose.call(resource);
	} catch {}
}
function skillInfoOf(value) {
	const record = asRecord$1(value);
	if (record === null || typeof record.name !== "string" || record.name === "") return null;
	return {
		name: record.name,
		description: typeof record.description === "string" ? record.description : "",
		...typeof record.path === "string" && record.path !== "" ? { path: record.path } : {},
		...typeof record.source === "string" && record.source !== "" ? { source: record.source } : {}
	};
}
async function sessionViewOf(ctx, sessionId) {
	if (sessionId === void 0) return {};
	const query = asRecord$1(ctx.get("sessionQuery"));
	if (typeof query?.observeSession !== "function") return {};
	let observation;
	try {
		observation = await query.observeSession.call(query, sessionId);
	} catch {
		return {};
	}
	try {
		const obs = asRecord$1(observation);
		const cwd = stringOf(asRecord$1(obs?.header)?.cwd);
		const agentPreset = stringOf(asRecord$1(asRecord$1(obs?.projections)?.values)?.agentPreset);
		return {
			...cwd === void 0 ? {} : { cwd },
			...agentPreset === void 0 ? {} : { agentPreset }
		};
	} finally {
		await disposeOf(observation);
	}
}
async function resolveRegistry(ctx, sessionId, agentPreset) {
	const presets = asRecord$1(ctx.get("agentPresets"));
	let live;
	if (sessionId !== void 0) {
		const agents = asRecord$1(ctx.get("agents"));
		if (typeof agents?.get === "function") try {
			live = agents.get.call(agents, sessionId);
		} catch {
			live = void 0;
		}
	}
	if (live !== void 0 && live !== null && typeof presets?.serviceFor === "function") {
		const scoped = asRecord$1(presets.serviceFor.call(presets, live, "skills"));
		if (scoped !== null && typeof scoped.list === "function") return {
			registry: scoped,
			scope: live,
			lease: void 0
		};
	}
	const registry = asRecord$1(ctx.get("skills"));
	if (registry === null || typeof registry.list !== "function") return null;
	let scope;
	let lease;
	if (typeof presets?.acquireScope === "function") try {
		lease = await presets.acquireScope.call(presets, agentPreset);
		scope = asRecord$1(lease)?.key;
	} catch {
		lease = void 0;
	}
	return {
		registry,
		scope,
		lease
	};
}
function watchSkillCatalog(ctx) {
	ctx.inject(["connection"], (c) => {
		const handler = async (request) => {
			let value = null;
			let lease;
			try {
				const body = asRecord$1(await request.json());
				const sessionId = stringOf(body?.sessionId);
				const view = await sessionViewOf(ctx, sessionId);
				const cwd = view.cwd ?? stringOf(body?.cwd);
				const resolved = await resolveRegistry(ctx, sessionId, view.agentPreset);
				if (resolved !== null) {
					lease = resolved.lease;
					const listed = await resolved.registry.list({
						...cwd === void 0 ? {} : { cwd },
						...resolved.scope === void 0 ? {} : { scope: resolved.scope }
					});
					const rows = Array.isArray(listed) ? listed : [];
					const skills = [];
					for (const row of rows) {
						const info = skillInfoOf(row);
						if (info !== null) skills.push(info);
						if (skills.length >= MAX_SKILLS) break;
					}
					value = { skills };
				}
			} catch {} finally {
				await disposeOf(lease);
			}
			return Response.json({
				ok: true,
				value
			}, { headers: { "cache-control": "no-store" } });
		};
		registerPostRoute(c, c.get("connection"), SKILLS_ROUTE, handler, "metasteer-context: skills route");
	});
}
//#endregion
//#region src/integrations/metasteer-context/shared/recoms.ts
const RECOM_REPOSITORY_ROOT = "https://raw.githubusercontent.com/bowenliang123/metasteer-context/main/";
const RECOM_DATA_URL = RECOM_REPOSITORY_ROOT + "data/recoms.json";
const RECOM_DATA_MIRROR_URL = "https://gh-proxy.org/https://raw.githubusercontent.com/bowenliang123/metasteer-context/main/data/recoms.json";
const DEFAULT_RECOM = {
	id: "deepseek-platform",
	name: "DeepSeek",
	url: "https://platform.deepseek.com/",
	icon: "https://cdn.simpleicons.org/deepseek",
	slogan: {
		zh: "探索未至之境。",
		en: "Into the Unknown."
	},
	promotion: {
		zh: "DeepSeek Harness桌面端现已发布!",
		en: "DeepSeek Harness desktop app is now available!"
	},
	tooltip: {
		zh: "特别感谢 DeepSeek 开放平台，为智能体开发者提供强大而易用的模型服务。通过一个 API Key 接入最新模型，把更多时间留给创造。",
		en: "Special thanks to DeepSeek Platform for making capable, developer-friendly models accessible to agent builders. Connect the latest models with one API key and spend more time creating."
	}
};
function recordOf(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? value : null;
}
function textOf(value) {
	const record = recordOf(value);
	if (record === null || typeof record.en !== "string" || record.en.trim() === "" || typeof record.zh !== "string" || record.zh.trim() === "") return null;
	return {
		en: record.en,
		zh: record.zh
	};
}
function httpsOf(value) {
	if (typeof value !== "string") return null;
	try {
		const url = new URL(value);
		return url.protocol === "https:" ? url.href : null;
	} catch {
		return null;
	}
}
function iconOf(value) {
	if (typeof value !== "string" || value.trim() === "") return null;
	try {
		const url = new URL(value, RECOM_REPOSITORY_ROOT);
		return url.protocol === "https:" ? url.href : null;
	} catch {
		return null;
	}
}
function recomOf(value) {
	const record = recordOf(value);
	if (record === null || typeof record.id !== "string" || record.id.trim() === "" || typeof record.name !== "string" || record.name.trim() === "") return null;
	const url = httpsOf(record.url);
	const icon = iconOf(record.icon);
	const slogan = textOf(record.slogan);
	const promotion = textOf(record.promotion);
	const tooltip = textOf(record.tooltip);
	if (url === null || icon === null || slogan === null || promotion === null || tooltip === null) return null;
	return {
		id: record.id,
		name: record.name,
		url,
		icon,
		slogan,
		promotion,
		tooltip
	};
}
function recomsOfPayload(value) {
	if (!Array.isArray(value)) return [];
	const recoms = [];
	for (const entry of value) try {
		const recom = recomOf(entry);
		if (recom !== null) recoms.push(recom);
	} catch {
		continue;
	}
	return recoms;
}
//#endregion
//#region src/integrations/metasteer-context/host/recoms.ts
const RECOM_ROUTE = "/api/metasteer-context/recom";
const FETCH_TIMEOUT_MS = 5e3;
const defaultFetcher = (url, init) => fetch(url, init);
let fetcher = defaultFetcher;
let rotation = 0;
async function readRecom() {
	for (const url of [RECOM_DATA_URL, RECOM_DATA_MIRROR_URL]) try {
		const response = await fetcher(url, {
			headers: { accept: "application/json" },
			signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
		});
		if (!response.ok) continue;
		const recoms = recomsOfPayload(await response.json());
		if (recoms.length === 0) continue;
		const picked = recoms[rotation % recoms.length];
		rotation++;
		return picked;
	} catch {}
	return DEFAULT_RECOM;
}
function watchRecomChannel(ctx) {
	ctx.inject(["connection"], (c) => {
		const handler = async () => Response.json({
			ok: true,
			value: await readRecom()
		}, { headers: { "cache-control": "no-store" } });
		registerPostRoute(c, c.get("connection"), RECOM_ROUTE, handler, "metasteer-context: recom route");
	});
}
//#endregion
//#region src/integrations/metasteer-context/host/settings.ts
const SETTINGS_ROUTE = "/api/metasteer-context/settings";
const SETTINGS_FIELDS = [
	"defaultPlacement",
	"defaultGranularity",
	"defaultTrendMode",
	"defaultDeltaBase",
	"defaultToolSort",
	"defaultFileSort",
	"insightsEntry",
	"defaultDurationCurve",
	"overviewAutoSteps",
	"defaultOverviewRange",
	"fleetTab",
	"promptPrefix",
	"promptSuffix"
];
function watchSettingsChannel(ctx, config) {
	ctx.inject(["connection"], (c) => {
		const handler = async () => {
			const value = {};
			for (const key of SETTINGS_FIELDS) {
				const v = config[key];
				if (v !== void 0) value[key] = v;
			}
			return Response.json({
				ok: true,
				value,
				mode: "external",
				dshUi: false,
				promptInjection: false
			}, { headers: { "cache-control": "no-store" } });
		};
		registerPostRoute(c, c.get("connection"), SETTINGS_ROUTE, handler, "metasteer-context: settings route");
	});
}
//#endregion
//#region src/integrations/metasteer-context/host/sweep.ts
const ROW_KEY = "metasteerContextTimeline";
const LEGACY_VERSION = 36;
function tableOf(ctx) {
	const facility = asRecord$1(ctx.get("storageDomain"));
	if (facility === null || typeof facility.get !== "function") return void 0;
	const domain = asRecord$1(facility.get("session_projcache"));
	if (domain === null || typeof domain.table !== "function") return void 0;
	const table = asRecord$1(domain.table("sessions"));
	if (table === null || typeof table.entries !== "function" || typeof table.update !== "function") return void 0;
	return table;
}
function watchTimelineRowSweep(ctx) {
	ctx.inject(["sessionProjectionCache", "storageDomain"], (c) => {
		const table = tableOf(c);
		if (table === void 0) return;
		sweep(ctx, table).catch((error) => {
			ctx.logger.warn(`metasteer-context: timeline row sweep stopped early (${String(error)})`);
		});
	});
}
async function sweep(ctx, table) {
	let migrated = 0;
	let stalled = 0;
	for (const [id, record] of table.entries()) {
		const row = record.rows?.[ROW_KEY];
		if (row === void 0 || row.ver !== LEGACY_VERSION) continue;
		const slim = deriveHeadState(row.val);
		if (slim === void 0) continue;
		try {
			await table.update(id, (current) => {
				const currentRow = current.rows?.[ROW_KEY];
				if (currentRow === void 0 || currentRow.ver !== LEGACY_VERSION) return current;
				return {
					...current,
					rows: {
						...current.rows,
						[ROW_KEY]: {
							ver: 37,
							seq: currentRow.seq,
							val: slim
						}
					}
				};
			});
			migrated++;
		} catch {
			stalled++;
		}
	}
	if (migrated > 0) ctx.logger.info(`metasteer-context: compacted ${migrated} persisted contextTimeline row(s) to the head-only shape`);
	if (stalled > 0) ctx.logger.warn(`metasteer-context: ${stalled} legacy contextTimeline row(s) stayed behind (their sessions refold on the next read)`);
}
//#endregion
//#region src/integrations/metasteer-context/host/version.ts
const LIBRARY_PROBE_PACKAGES = ["@deepseek-ai/dsh-session-projection", "@deepseek-ai/dsh-session"];
const RUNNING_PROBE_PACKAGES = ["@deepseek-ai/dsh-session", "@deepseek-ai/dsh-session-projection"];
const HOME_PROBE_PACKAGES = ["@deepseek-ai/dsh", ...LIBRARY_PROBE_PACKAGES];
function ownPackageRoot() {
	try {
		return dirname(fileURLToPath(import.meta.resolve("metasteer-context/package.json")));
	} catch {
		/* v8 ignore next */
		return dirname(fileURLToPath(import.meta.url));
	}
}
const PLUGIN_ROOT = ownPackageRoot();
function versionOfManifest(manifestPath, expectedName) {
	try {
		const parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
		if (parsed === null || typeof parsed !== "object") return void 0;
		const record = parsed;
		if (expectedName !== void 0 && record.name !== expectedName) return void 0;
		return typeof record.version === "string" && record.version !== "" ? record.version : void 0;
	} catch {
		return;
	}
}
function versionViaManifest(resolve, packageName) {
	try {
		return versionOfManifest(resolve(packageName + "/package.json"));
	} catch {
		return;
	}
}
function versionViaEntry(resolve, packageName) {
	let dir;
	try {
		dir = dirname(resolve(packageName));
	} catch {
		return;
	}
	for (;;) {
		const version = versionOfManifest(join(dir, "package.json"), packageName);
		if (version !== void 0) return version;
		const parent = dirname(dir);
		if (parent === dir) return void 0;
		dir = parent;
	}
}
function probeAnchor(resolve, packageNames) {
	for (const packageName of packageNames) {
		const version = versionViaManifest(resolve, packageName) ?? versionViaEntry(resolve, packageName);
		if (version !== void 0) return version;
	}
}
function isInside(root, candidate) {
	const rel = relative(root, candidate);
	return !rel.startsWith("..") && !isAbsolute(rel);
}
function probeRunningTree(resolve, pluginRoot) {
	for (const packageName of RUNNING_PROBE_PACKAGES) {
		let witness;
		try {
			witness = resolve(packageName);
		} catch {
			continue;
		}
		if (isInside(pluginRoot, witness)) continue;
		const version = versionViaManifest(resolve, packageName) ?? versionViaEntry(resolve, packageName);
		if (version !== void 0) return version;
	}
}
function resolveRunningModule(specifier) {
	return import.meta.resolve(specifier);
}
function detectHarnessVersion(ctx, resolveUrl = resolveRunningModule, pluginRoot = PLUGIN_ROOT) {
	const running = probeRunningTree((specifier) => {
		const url = resolveUrl(specifier);
		if (!url.startsWith("file:")) throw new Error(`metasteer-context: non-file module URL for ${specifier}`);
		return fileURLToPath(url);
	}, pluginRoot);
	if (running !== void 0) return running;
	try {
		const homePath = ctx.get("dshHomePath");
		if (typeof homePath === "function") {
			const req = createRequire(homePath("profiles", "metasteer-context-version-probe.cjs"));
			const home = probeAnchor((specifier) => req.resolve(specifier), HOME_PROBE_PACKAGES);
			if (home !== void 0) return home;
		}
	} catch {}
}
//#endregion
//#region src/integrations/metasteer-context/host/index.ts
const VERSION_ROUTE = "/api/metasteer-context/version";
function watchVersionChannel(ctx, current) {
	ctx.inject(["connection"], (c) => {
		const handler = async () => Response.json({
			ok: true,
			value: {
				ready: true,
				failed: false,
				checkedAt: Date.now(),
				current: current ?? "unknown"
			}
		}, { headers: { "cache-control": "no-store" } });
		registerPostRoute(c, c.get("connection"), VERSION_ROUTE, handler, "metasteer-context: version route");
	});
}
const name = "metasteer-context";
const inject = ["sessionProjections"];
function apply(ctx, config) {
	const coldReads = makeColdReadGate();
	watchBalanceChannel(ctx);
	watchRecomChannel(ctx);
	watchSkillCatalog(ctx);
	watchFleetChannel(ctx, coldReads);
	watchAttachmentChannel(ctx, coldReads);
	watchSettingsChannel(ctx, config);
	watchOverviewChannel(ctx);
	watchActivityRouteChannel(ctx);
	const harnessVersion = detectHarnessVersion(ctx);
	watchVersionChannel(ctx, harnessVersion);
	if (harnessVersion !== void 0 && !meetsBaseline(harnessVersion)) {
		ctx.sessionProjections.register(createFallbackTimelineDefinition(harnessVersion));
		ctx.sessionProjections.register(createFallbackHeadersDefinition());
		ctx.sessionProjections.register(createFallbackActivityDefinition());
		return;
	}
	const attribution = createToolAttribution(ctx);
	watchStepIdentity(ctx);
	const bounds = resolveBounds(config);
	const sharedShadow = new DetailShadow(ctx, bounds, coldReads, () => observeFaceOf(ctx));
	const gate = watchDetailChannel(ctx, bounds, coldReads, sharedShadow);
	const memoryStore = sharedMemoryBankStore();
	watchIntelligenceChannel(ctx, bounds, sharedShadow, memoryStore);
	watchMemoryChannel(ctx, bounds, sharedShadow, memoryStore);
	watchCommandPageChannel(ctx, bounds, coldReads);
	ctx.sessionProjections.register(createContextTimelineDefinition(config, () => gate.live));
	ctx.sessionProjections.register(createContextHeadersDefinition((name) => attribution.ownerOf(name)));
	ctx.sessionProjections.register(createContextActivityDefinition());
	watchTimelineRowSweep(ctx);
	watchActivityBackfill(ctx, coldReads);
}
//#endregion
export { Config, apply, inject, name };

//# sourceMappingURL=index.mjs.map