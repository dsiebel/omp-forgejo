/**
 * Small, deterministic Forgejo tools for the coding agent.
 *
 * The tools deliberately return compact, human-readable summaries instead of raw API
 * responses. The API token is never included in tool output. Two separate identities are
 * used so review activity is never attributed to the account that authors code changes:
 *
 *   - Code token (FORGEJO_TOKEN, FORGEJO_TOKEN_FILE, or ~/.config/forgejo/token): used by
 *     every forgejo/forgejo_issue/forgejo_repo action (PR/issue/repo management and reads).
 *   - Review token (FORGEJO_REVIEWER_TOKEN, FORGEJO_REVIEWER_TOKEN_FILE, or
 *     ~/.config/forgejo/reviewer_token): used by every forgejo_review action (listing,
 *     inspecting, creating, submitting, replying to, or deleting reviews). Falls back to
 *     the code token when no dedicated reviewer identity is configured.
 *
 * Tools:
 *   forgejo        Pull requests, commits, CI status/timeline, comments, and merging.
 *   forgejo_issue  Issues, issue comments/timeline, and labels.
 *   forgejo_review Pull-request reviews and inline-review replies.
 *   forgejo_repo   Repository metadata, permissions, branch protection, and file retrieval.
 *
 * `repo` defaults to owner/name inferred from the `origin` remote in the tool cwd.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { StringEnum } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

type JsonObject = Record<string, unknown>;

type ForgejoContext = {
	cwd: string;
};

function getBaseUrl(): string {
	const url = process.env.FORGEJO_URL?.trim();
	if (!url) {
		throw new Error(
			"FORGEJO_URL is not set. Point it at your Forgejo instance, e.g. FORGEJO_URL=https://git.example.com.",
		);
	}
	return url.replace(/\/+$/, "");
}

type TokenRole = "code" | "review";

function readTokenFile(path: string | undefined): string | undefined {
	if (!path) return undefined;
	try {
		const value = readFileSync(path, "utf8").trim();
		return value || undefined;
	} catch {
		return undefined;
	}
}

// Identity for the forgejo/forgejo_issue/forgejo_repo tools: PR/issue/repo management and reads.
function getCodeToken(): string {
	const fromEnv = process.env.FORGEJO_TOKEN?.trim();
	if (fromEnv) return fromEnv;

	const fromFile =
		readTokenFile(process.env.FORGEJO_TOKEN_FILE?.trim()) ??
		readTokenFile(join(homedir(), ".config", "forgejo", "token"));
	if (fromFile) return fromFile;

	throw new Error(
		"No Forgejo token found. Set FORGEJO_TOKEN, FORGEJO_TOKEN_FILE, or create ~/.config/forgejo/token.",
	);
}

// Identity for every forgejo_review action, so review activity (including read-only
// inspection) is never attributed to the code-change account. Falls back to the code token
// when no reviewer identity is set up.
function getReviewToken(): string {
	const fromEnv = process.env.FORGEJO_REVIEWER_TOKEN?.trim();
	if (fromEnv) return fromEnv;

	const fromFile =
		readTokenFile(process.env.FORGEJO_REVIEWER_TOKEN_FILE?.trim()) ??
		readTokenFile(join(homedir(), ".config", "forgejo", "reviewer_token"));
	if (fromFile) return fromFile;

	return getCodeToken();
}

function getToken(role: TokenRole): string {
	return role === "review" ? getReviewToken() : getCodeToken();
}

function inferRepo(cwd: string): string {
	let remote: string;
	try {
		remote = execFileSync("git", ["remote", "get-url", "origin"], {
			cwd,
			encoding: "utf8",
		}).trim();
	} catch {
		throw new Error("Could not read git remote 'origin'. Pass `repo` as owner/name.");
	}

	let path: string | undefined;
	const scpMatch = remote.match(/^[^@]+@[^:]+:(.+)$/);
	if (scpMatch) {
		path = scpMatch[1];
	} else {
		try {
			path = new URL(remote).pathname.replace(/^\/+/, "");
		} catch {
			path = undefined;
		}
	}

	const parts = path?.replace(/\.git$/, "").replace(/\/+$/, "").split("/").filter(Boolean) ?? [];
	if (parts.length < 2) {
		throw new Error(`Could not parse owner/name from git remote "${remote}". Pass repo explicitly.`);
	}
	return `${parts.at(-2)}/${parts.at(-1)}`;
}

function resolveRepo(repo: string | undefined, cwd: string): { owner: string; name: string; full: string } {
	const value = repo?.trim() || inferRepo(cwd);
	const parts = value.split("/").filter(Boolean);
	if (parts.length !== 2) throw new Error(`Invalid repo "${value}". Expected owner/name.`);
	return { owner: parts[0], name: parts[1], full: `${parts[0]}/${parts[1]}` };
}

function repoPath(repo: { owner: string; name: string }): string {
	return `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
}

function requiredNumber(value: number | undefined, field: string): number {
	if (value === undefined || !Number.isInteger(value) || value < 1) {
		throw new Error(`${field} must be a positive integer.`);
	}
	return value;
}

function limitValue(value: number | undefined): number {
	const limit = value ?? DEFAULT_LIMIT;
	if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
		throw new Error(`limit must be an integer from 1 to ${MAX_LIMIT}.`);
	}
	return limit;
}

function query(values: Record<string, string | number | undefined>): string {
	const params = new URLSearchParams();
	for (const [key, value] of Object.entries(values)) {
		if (value !== undefined) params.set(key, String(value));
	}
	const encoded = params.toString();
	return encoded ? `?${encoded}` : "";
}

async function api(
	method: string,
	path: string,
	body: unknown | undefined,
	signal: AbortSignal | undefined,
	role: TokenRole = "code",
): Promise<unknown> {
	const response = await fetch(`${getBaseUrl()}/api/v1${path}`, {
		method,
		headers: {
			Authorization: `token ${getToken(role)}`,
			Accept: "application/json",
			...(body === undefined ? {} : { "Content-Type": "application/json" }),
		},
		body: body === undefined ? undefined : JSON.stringify(body),
		signal,
	});

	const text = await response.text();
	let value: unknown = undefined;
	if (text) {
		try {
			value = JSON.parse(text);
		} catch {
			value = text;
		}
	}

	if (!response.ok) {
		const message =
			value && typeof value === "object" && "message" in value
				? String((value as JsonObject).message)
				: typeof value === "string"
					? value
					: response.statusText;
		throw new Error(`Forgejo API ${method} ${path}: HTTP ${response.status} - ${message}`);
	}
	return value;
}

function object(value: unknown): JsonObject {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
}

function string(value: unknown, fallback = ""): string {
	return typeof value === "string" ? value : fallback;
}

function number(value: unknown): number | undefined {
	return typeof value === "number" ? value : undefined;
}

function user(value: unknown): string {
	return string(object(value).login, "?");
}

function labels(value: unknown): string {
	if (!Array.isArray(value)) return "";
	return value.map((item) => string(object(item).name)).filter(Boolean).join(", ");
}

function shortSha(value: unknown): string {
	return string(value).slice(0, 10);
}

function lineList(items: unknown[], render: (item: JsonObject) => string, empty: string): string {
	return items.length ? items.map((item) => render(object(item))).join("\n") : empty;
}

function prSummary(pr: JsonObject): string {
	const numberValue = number(pr.number) ?? number(pr.index) ?? 0;
	const state = string(pr.state, "unknown");
	const title = string(pr.title, "(untitled)");
	const head = object(pr.head);
	const base = object(pr.base);
	const branch = string(head.ref || pr.head_branch);
	const target = string(base.ref || pr.base_branch);
	const sha = shortSha(head.sha || pr.head_sha);
	const url = string(pr.html_url || pr.url);
	const branches = branch || target ? ` ${branch || "?"}->${target || "?"}` : "";
	const revision = sha ? ` @${sha}` : "";
	return `#${numberValue} [${state}] ${title}${branches}${revision}${url ? ` — ${url}` : ""}`;
}

function commentSummary(comment: JsonObject): string {
	const id = number(comment.id);
	const author = user(comment.user);
	const body = string(comment.body).replace(/\s+/g, " ").trim();
	const created = string(comment.created_at).replace("T", " ").replace(/\.\d+Z$/, "Z");
	return `${id === undefined ? "?" : id} ${author}${created ? ` ${created}` : ""}: ${body}`;
}

function commitSummary(commit: JsonObject): string {
	const commitObject = object(commit.commit);
	const message = string(commit.message || commitObject.message).split("\n", 1)[0].trim();
	return `${shortSha(commit.sha)} ${message}`.trim();
}

function statusSummary(status: JsonObject): string {
	const context = string(status.context || status.context_name, "(no context)");
	const state = string(status.status || status.state, "unknown");
	const description = string(status.description).replace(/\s+/g, " ").trim();
	return `${context}: ${state}${description ? ` — ${description}` : ""}`;
}

function inlineLocation(comment: JsonObject): string {
	const path = string(comment.path);
	const position =
		number(comment.position) ??
		number(comment.original_position) ??
		number(comment.new_position) ??
		number(comment.old_position);
	return path ? `${path}:${position ?? "?"}` : "general";
}

function timelineSummary(item: JsonObject): string {
	const kind = string(item.type || item.event || item.action || item.ref_action, "event");
	const author = item.user ? user(item.user) : "?";
	const created = string(item.created_at).replace("T", " ").replace(/\.\d+Z$/, "Z");
	const body = string(item.body || item.title || item.commit_id || item.ref_comment || item.ref_type)
		.replace(/\s+/g, " ")
		.trim();
	return `${number(item.id) ?? "?"} ${kind} ${author}${created ? ` ${created}` : ""}${body ? `: ${body}` : ""}`;
}

function encodePathSegments(value: string): string {
	return value
		.split("/")
		.filter((part) => part.length > 0)
		.map((part) => encodeURIComponent(part))
		.join("/");
}

function toolResult(text: string, details: JsonObject = {}) {
	return { content: [{ type: "text" as const, text }], details };
}

const repoParameter = Type.Optional(
	Type.String({ description: "Repository as owner/name. Defaults to the git origin remote." }),
);
const numberParameter = Type.Optional(Type.Number({ description: "Positive issue or pull-request number." }));
const limitParameter = Type.Optional(Type.Number({ description: "Maximum results (1-100, default 50)." }));

const prParameters = Type.Object({
	action: StringEnum(
		[
			"pr-list",
			"pr-view",
			"pr-create",
			"pr-update",
			"pr-comments",
			"pr-comment",
			"pr-files",
			"pr-commits",
			"pr-status",
			"pr-timeline",
			"pr-merge",
		] as const,
	),
	repo: repoParameter,
	number: numberParameter,
	state: Type.Optional(StringEnum(["open", "closed", "all"] as const)),
	page: Type.Optional(Type.Number({ description: "Page number (default 1)." })),
	limit: limitParameter,
	head: Type.Optional(Type.String({ description: "Source branch for pr-create." })),
	base: Type.Optional(Type.String({ description: "Target branch for pr-create/update (default main)." })),
	title: Type.Optional(Type.String({ description: "Pull-request title." })),
	body: Type.Optional(Type.String({ description: "Pull-request description or comment body." })),
	includeBody: Type.Optional(Type.Boolean({ description: "Include the full PR description in pr-view (default false)." })),
	sha: Type.Optional(Type.String({ description: "Commit SHA for pr-status (defaults to the PR head SHA)." })),
	method: Type.Optional(StringEnum(["merge", "squash", "rebase"] as const)),
});
export type ForgejoPullRequestInput = Static<typeof prParameters>;

const forgejoPullRequestTool = defineTool({
	name: "forgejo",
	label: "Forgejo pull requests",
	description:
		"Deterministic Forgejo pull-request operations: list/view/create/update PRs, inspect comments/files/commits/CI status/timeline, add comments, or merge. Results are compact; repo defaults to the current git origin.",
	promptSnippet: "Inspect and manage Forgejo pull requests without writing API scripts",
	parameters: prParameters,
	async execute(_toolCallId, params, signal, _onUpdate, ctx: ForgejoContext) {
		const repo = resolveRepo(params.repo, ctx.cwd);
		const path = repoPath(repo);
		const limit = limitValue(params.limit);
		const page = params.page ?? 1;
		if (!Number.isInteger(page) || page < 1) throw new Error("page must be a positive integer.");

		switch (params.action) {
			case "pr-list": {
				const state = params.state ?? "open";
				const prs = (await api(
					"GET",
					`${path}/pulls${query({ state, page, limit })}`,
					undefined,
					signal,
				)) as unknown[];
				return toolResult(lineList(prs, prSummary, `No ${state} pull requests in ${repo.full}.`), {
					count: prs.length,
					repo: repo.full,
					state,
					page,
				});
			}

			case "pr-view": {
				const prNumber = requiredNumber(params.number, "number");
				const pr = object(await api("GET", `${path}/pulls/${prNumber}`, undefined, signal));
				const head = object(pr.head);
				const base = object(pr.base);
				const mergeStatus = pr.merged === true ? "merged" : pr.mergeable === true ? "mergeable" : pr.mergeable === false ? "conflicts" : "unknown";
				const text = [
					prSummary(pr),
					`Author: ${user(pr.user)} | merge: ${mergeStatus}`,
					`Head: ${string(head.ref, "?")} @${shortSha(head.sha)} -> ${string(base.ref, "?")}`,
					`Labels: ${labels(pr.labels) || "(none)"}`,
					params.includeBody ? `Description: ${string(pr.body).trim() || "(none)"}` : "Description: (omitted; pass includeBody=true to include it)",
				].join("\n");
				return toolResult(text, { number: prNumber, repo: repo.full, headSha: head.sha, state: pr.state, mergeStatus });
			}

			case "pr-create": {
				if (!params.head?.trim()) throw new Error("pr-create requires `head`.");
				if (!params.title?.trim()) throw new Error("pr-create requires `title`.");
				const pr = object(await api("POST", `${path}/pulls`, {
					head: params.head,
					base: params.base ?? "main",
					title: params.title,
					body: params.body ?? "",
				}, signal));
				return toolResult(`Created ${prSummary(pr)}`, { number: pr.number, url: pr.html_url });
			}

			case "pr-update": {
				const prNumber = requiredNumber(params.number, "number");
				if (params.title === undefined && params.body === undefined && params.base === undefined) {
					throw new Error("pr-update requires at least one of `title`, `body`, or `base`.");
				}
				const update: JsonObject = {};
				if (params.title !== undefined) update.title = params.title;
				if (params.body !== undefined) update.body = params.body;
				if (params.base !== undefined) update.base = params.base;
				const pr = object(await api("PATCH", `${path}/pulls/${prNumber}`, update, signal));
				return toolResult(`Updated ${prSummary(pr)}`, { number: prNumber, url: pr.html_url });
			}

			case "pr-comments": {
				const prNumber = requiredNumber(params.number, "number");
				const comments = (await api("GET", `${path}/issues/${prNumber}/comments${query({ page, limit })}`, undefined, signal)) as unknown[];
				return toolResult(lineList(comments, commentSummary, `No comments on PR #${prNumber}.`), { number: prNumber, count: comments.length });
			}

			case "pr-comment": {
				const prNumber = requiredNumber(params.number, "number");
				if (!params.body?.trim()) throw new Error("pr-comment requires non-empty `body`.");
				const comment = object(await api("POST", `${path}/issues/${prNumber}/comments`, { body: params.body }, signal));
				return toolResult(`Added comment ${number(comment.id) ?? "?"} to PR #${prNumber}.`, { number: prNumber, commentId: comment.id, url: comment.html_url });
			}

			case "pr-files": {
				const prNumber = requiredNumber(params.number, "number");
				const files = (await api("GET", `${path}/pulls/${prNumber}/files${query({ page, limit })}`, undefined, signal)) as unknown[];
				return toolResult(lineList(files, (file) => {
					const name = string(file.filename, "?");
					return `${string(file.status, "modified")} +${number(file.additions) ?? 0} -${number(file.deletions) ?? 0} ${name}`;
				}, `No changed files in PR #${prNumber}.`), { number: prNumber, count: files.length });
			}

			case "pr-commits": {
				const prNumber = requiredNumber(params.number, "number");
				const commits = (await api("GET", `${path}/pulls/${prNumber}/commits${query({ page, limit })}`, undefined, signal)) as unknown[];
				return toolResult(lineList(commits, commitSummary, `No commits in PR #${prNumber}.`), { number: prNumber, count: commits.length });
			}

			case "pr-status": {
				const prNumber = params.number === undefined ? undefined : requiredNumber(params.number, "number");
				let sha = params.sha?.trim();
				if (!sha && prNumber !== undefined) {
					const pr = object(await api("GET", `${path}/pulls/${prNumber}`, undefined, signal));
					sha = string(object(pr.head).sha);
				}
				if (!sha) throw new Error("pr-status requires `sha` or `number`.");
				const status = object(await api("GET", `${path}/commits/${encodeURIComponent(sha)}/status`, undefined, signal));
				const statuses = Array.isArray(status.statuses) ? status.statuses : [];
				const overall = string(status.state, "unknown");
				return toolResult(`Commit ${shortSha(sha)}: ${overall}\n${lineList(statuses, statusSummary, "No individual statuses reported.")}`, {
					repo: repo.full,
					sha,
					overall,
					count: statuses.length,
				});
			}

			case "pr-timeline": {
				const prNumber = requiredNumber(params.number, "number");
				const timeline = (await api("GET", `${path}/issues/${prNumber}/timeline${query({ page, limit })}`, undefined, signal)) as unknown[];
				return toolResult(lineList(timeline, timelineSummary, `No timeline events on PR #${prNumber}.`), {
					number: prNumber,
					count: timeline.length,
					page,
				});
			}

			case "pr-merge": {
				const prNumber = requiredNumber(params.number, "number");
				const method = params.method ?? "merge";
				await api("POST", `${path}/pulls/${prNumber}/merge`, { Do: method }, signal);
				return toolResult(`Merge requested for PR #${prNumber} in ${repo.full} using ${method}.`, { number: prNumber, method });
			}

			default: {
				const exhaustive: never = params.action;
				throw new Error(`Unknown action: ${String(exhaustive)}`);
			}
		}
	},
});

const issueParameters = Type.Object({
	action: StringEnum([
		"issue-list",
		"issue-view",
		"issue-create",
		"issue-update",
		"issue-comments",
		"issue-comment",
		"issue-labels",
		"issue-label-add",
		"issue-label-remove",
		"issue-label-set",
		"issue-timeline",
	] as const),
	repo: repoParameter,
	number: numberParameter,
	state: Type.Optional(StringEnum(["open", "closed", "all"] as const)),
	page: Type.Optional(Type.Number({ description: "Page number (default 1)." })),
	limit: limitParameter,
	title: Type.Optional(Type.String({ description: "Issue title." })),
	body: Type.Optional(Type.String({ description: "Issue description or comment body." })),
	labels: Type.Optional(Type.Array(Type.String(), { description: "Exact label names for issue-label-set." })),
	includeBody: Type.Optional(Type.Boolean({ description: "Include the full issue description in issue-view (default false)." })),
	label: Type.Optional(Type.String({ description: "Exact label name for add/remove." })),
});
export type ForgejoIssueInput = Static<typeof issueParameters>;

async function findLabel(repoPath: string, name: string, signal: AbortSignal | undefined): Promise<JsonObject> {
	const all = (await api("GET", `${repoPath}/labels?limit=${MAX_LIMIT}`, undefined, signal)) as unknown[];
	const found = all.find((candidate) => string(object(candidate).name) === name);
	if (!found) throw new Error(`Forgejo label not found: ${name}`);
	return object(found);
}

const forgejoIssueTool = defineTool({
	name: "forgejo_issue",
	label: "Forgejo issues",
	description:
		"Deterministic Forgejo issue operations: list/view/create/update issues, inspect/add comments and timeline events, and manage labels by exact name. Results are compact.",
	promptSnippet: "Inspect and update Forgejo issues and labels without writing API scripts",
	parameters: issueParameters,
	async execute(_toolCallId, params, signal, _onUpdate, ctx: ForgejoContext) {
		const repo = resolveRepo(params.repo, ctx.cwd);
		const path = repoPath(repo);
		const limit = limitValue(params.limit);
		const page = params.page ?? 1;
		if (!Number.isInteger(page) || page < 1) throw new Error("page must be a positive integer.");

		switch (params.action) {
			case "issue-list": {
				const state = params.state ?? "open";
				const issues = (await api("GET", `${path}/issues${query({ state, type: "issues", page, limit })}`, undefined, signal)) as unknown[];
				return toolResult(lineList(issues, (issue) => `#${number(issue.number) ?? "?"} [${string(issue.state)}] ${string(issue.title)}${string(issue.html_url) ? ` — ${issue.html_url}` : ""}`, `No ${state} issues in ${repo.full}.`), { repo: repo.full, state, count: issues.length, page });
			}

			case "issue-view": {
				const issueNumber = requiredNumber(params.number, "number");
				const issue = object(await api("GET", `${path}/issues/${issueNumber}`, undefined, signal));
				return toolResult([
					`#${issueNumber} [${string(issue.state)}] ${string(issue.title)}`,
					`Author: ${user(issue.user)} | Labels: ${labels(issue.labels) || "(none)"}`,
					`URL: ${string(issue.html_url)}`,
					"",
					params.includeBody ? string(issue.body).trim() || "(no description)" : "(description omitted; pass includeBody=true to include it)",
				].join("\n"), { number: issueNumber, repo: repo.full, state: issue.state, labels: issue.labels });
			}

			case "issue-create": {
				if (!params.title?.trim()) throw new Error("issue-create requires `title`.");
				const issue = object(await api("POST", `${path}/issues`, { title: params.title, body: params.body ?? "" }, signal));
				return toolResult(`Created issue #${number(issue.number) ?? "?"}: ${string(issue.title)}${issue.html_url ? ` — ${issue.html_url}` : ""}`, { number: issue.number, url: issue.html_url });
			}

			case "issue-update": {
				const issueNumber = requiredNumber(params.number, "number");
				if (params.title === undefined && params.body === undefined && params.state === undefined) throw new Error("issue-update requires `title`, `body`, or `state`.");
				const update: JsonObject = {};
				if (params.title !== undefined) update.title = params.title;
				if (params.body !== undefined) update.body = params.body;
				if (params.state !== undefined) {
					if (params.state === "all") throw new Error("issue-update state must be open or closed.");
					update.state = params.state;
				}
				const issue = object(await api("PATCH", `${path}/issues/${issueNumber}`, update, signal));
				return toolResult(`Updated issue #${issueNumber} [${string(issue.state)}] ${string(issue.title)}.`, { number: issueNumber, state: issue.state, url: issue.html_url });
			}

			case "issue-comments": {
				const issueNumber = requiredNumber(params.number, "number");
				const comments = (await api("GET", `${path}/issues/${issueNumber}/comments${query({ page, limit })}`, undefined, signal)) as unknown[];
				return toolResult(lineList(comments, commentSummary, `No comments on issue #${issueNumber}.`), { number: issueNumber, count: comments.length });
			}

			case "issue-comment": {
				const issueNumber = requiredNumber(params.number, "number");
				if (!params.body?.trim()) throw new Error("issue-comment requires non-empty `body`.");
				const comment = object(await api("POST", `${path}/issues/${issueNumber}/comments`, { body: params.body }, signal));
				return toolResult(`Added comment ${number(comment.id) ?? "?"} to issue #${issueNumber}.`, { number: issueNumber, commentId: comment.id, url: comment.html_url });
			}

			case "issue-labels": {
				const available = (await api("GET", `${path}/labels?limit=${MAX_LIMIT}`, undefined, signal)) as unknown[];
				return toolResult(lineList(available, (label) => `${number(label.id) ?? "?"}: ${string(label.name)}`, "No repository labels."), { count: available.length });
			}

			case "issue-label-add": {
				const issueNumber = requiredNumber(params.number, "number");
				if (!params.label?.trim()) throw new Error("issue-label-add requires `label`.");
				const label = await findLabel(path, params.label, signal);
				await api("POST", `${path}/issues/${issueNumber}/labels`, { labels: [label.id] }, signal);
				return toolResult(`Added label "${params.label}" to issue #${issueNumber}.`, { number: issueNumber, label: params.label });
			}

			case "issue-label-remove": {
				const issueNumber = requiredNumber(params.number, "number");
				if (!params.label?.trim()) throw new Error("issue-label-remove requires `label`.");
				const label = await findLabel(path, params.label, signal);
				await api("DELETE", `${path}/issues/${issueNumber}/labels/${encodeURIComponent(String(label.id))}`, undefined, signal);
				return toolResult(`Removed label "${params.label}" from issue #${issueNumber}.`, { number: issueNumber, label: params.label });
			}

			case "issue-label-set": {
				const issueNumber = requiredNumber(params.number, "number");
				if (params.labels === undefined) throw new Error("issue-label-set requires `labels` (use [] to clear labels).");
				// Resolve every requested name before mutating the issue, so a typo cannot
				// leave the issue half-updated. PUT replaces the complete label set.
				const wanted: unknown[] = [];
				for (const name of params.labels) {
					const label = await findLabel(path, name, signal);
					wanted.push(label.id);
				}
				await api("PUT", `${path}/issues/${issueNumber}/labels`, { labels: wanted }, signal);
				return toolResult(`Set labels on issue #${issueNumber}: ${params.labels.length ? params.labels.join(", ") : "(none)"}.`, { number: issueNumber, labels: params.labels });
			}

			case "issue-timeline": {
				const issueNumber = requiredNumber(params.number, "number");
				const timeline = (await api("GET", `${path}/issues/${issueNumber}/timeline${query({ page, limit })}`, undefined, signal)) as unknown[];
				return toolResult(lineList(timeline, timelineSummary, `No timeline events on issue #${issueNumber}.`), {
					number: issueNumber,
					count: timeline.length,
					page,
				});
			}

			default: {
				const exhaustive: never = params.action;
				throw new Error(`Unknown action: ${String(exhaustive)}`);
			}
		}
	},
});

const reviewCommentParameters = Type.Object({
	body: Type.String({ description: "Inline comment text." }),
	path: Type.String({ description: "Repository-relative path of the commented file." }),
	position: Type.Optional(Type.Number({ description: "New-file diff position." })),
	oldPosition: Type.Optional(Type.Number({ description: "Old-file diff position." })),
	newPosition: Type.Optional(Type.Number({ description: "New-file diff position." })),
	old_position: Type.Optional(Type.Number()),
	new_position: Type.Optional(Type.Number()),
});

type ReviewCommentInput = Static<typeof reviewCommentParameters>;

function reviewCommentPayload(comment: ReviewCommentInput, index: number): JsonObject {
	const body = comment.body.trim();
	const path = comment.path.trim();
	if (!body) throw new Error(`comments[${index}].body must not be empty.`);
	if (!path) throw new Error(`comments[${index}].path must not be empty.`);

	const oldPosition = comment.oldPosition ?? comment.old_position;
	const newPosition = comment.newPosition ?? comment.new_position ?? comment.position;
	for (const [field, value] of [["oldPosition", oldPosition], ["position", newPosition]] as const) {
		if (value !== undefined && (!Number.isInteger(value) || value < 1)) {
			throw new Error(`comments[${index}].${field} must be a positive integer.`);
		}
	}
	if (oldPosition === undefined && newPosition === undefined) {
		throw new Error(`comments[${index}] requires position, oldPosition, or newPosition.`);
	}

	return {
		body: comment.body,
		path,
		...(oldPosition === undefined ? {} : { old_position: oldPosition }),
		...(newPosition === undefined ? {} : { new_position: newPosition }),
	};
}

const reviewParameters = Type.Object({
	action: StringEnum([
		"review-list",
		"review-comments",
		"review-inline-list",
		"review-create",
		"review-submit",
		"review-comment-reply",
		"review-delete",
	] as const),
	repo: repoParameter,
	number: numberParameter,
	reviewId: Type.Optional(Type.Number({ description: "Review ID for review-comments, submit, reply, or delete." })),
	commentId: Type.Optional(Type.Number({ description: "Inline comment ID for review-comment-reply." })),
	body: Type.Optional(Type.String({ description: "Review body." })),
	sha: Type.Optional(Type.String({ description: "Commit SHA being reviewed." })),
	event: Type.Optional(StringEnum(["APPROVE", "REQUEST_CHANGES", "COMMENT"] as const)),
	comments: Type.Optional(Type.Array(reviewCommentParameters, { description: "Inline comments for review-create." })),
	page: Type.Optional(Type.Number({ description: "Page number (default 1)." })),
	limit: limitParameter,
});
export type ForgejoReviewInput = Static<typeof reviewParameters>;

const repoParameters = Type.Object({
	action: StringEnum(["repo-view", "repo-user", "repo-permission", "repo-branch-protection", "repo-file"] as const),
	repo: repoParameter,
	username: Type.Optional(Type.String({ description: "Forgejo login for repo-permission (defaults to the token user)." })),
	branch: Type.Optional(Type.String({ description: "Branch for repo-branch-protection (default main)." })),
	filePath: Type.Optional(Type.String({ description: "Repository-relative path for repo-file." })),
	ref: Type.Optional(Type.String({ description: "Branch, tag, or commit for repo-file (default repository default branch)." })),
	maxChars: Type.Optional(Type.Number({ description: "Maximum file characters to return for repo-file (default 12000)." })),
});
export type ForgejoRepositoryInput = Static<typeof repoParameters>;

const forgejoRepositoryTool = defineTool({
	name: "forgejo_repo",
	label: "Forgejo repository",
	description: "Inspect Forgejo repository metadata, authenticated user, collaborator permission, branch protection, or fetch repository files.",
	promptSnippet: "Inspect Forgejo repository and access metadata without writing API scripts",
	parameters: repoParameters,
	async execute(_toolCallId, params, signal, _onUpdate, ctx: ForgejoContext) {
		const repo = resolveRepo(params.repo, ctx.cwd);
		const path = repoPath(repo);

		switch (params.action) {
			case "repo-view": {
				const value = object(await api("GET", path, undefined, signal));
				return toolResult([
					`${repo.full}: ${string(value.description).trim() || "(no description)"}`,
					`Default branch: ${string(object(value.default_branch).name || value.default_branch, "?")}`,
					`Visibility: ${value.private === true ? "private" : "public"} | Open issues: ${number(value.open_issues_count) ?? "?"} | Open PRs: ${number(value.open_prs_count) ?? "?"}`,
					`URL: ${string(value.html_url || value.website)}`,
				].join("\n"), { repo: repo.full, defaultBranch: value.default_branch, private: value.private });
			}

			case "repo-user": {
				const value = object(await api("GET", "/user", undefined, signal));
				return toolResult(`${string(value.login, "?")} (id ${number(value.id) ?? "?"})${value.email ? ` — ${value.email}` : ""}`, { login: value.login, id: value.id });
			}

			case "repo-permission": {
				let username = params.username?.trim();
				if (!username) {
					const current = object(await api("GET", "/user", undefined, signal));
					username = string(current.login);
				}
				if (!username) throw new Error("Could not determine the authenticated Forgejo user.");
				const value = object(await api("GET", `${path}/collaborators/${encodeURIComponent(username)}/permission`, undefined, signal));
				return toolResult(`${username}: ${string(value.permission, "unknown")}${value.user ? ` (${user(value.user)})` : ""}`, { repo: repo.full, username, permission: value.permission });
			}

			case "repo-branch-protection": {
				const branch = params.branch?.trim() || "main";
				const value = object(await api("GET", `${path}/branch_protections/${encodeURIComponent(branch)}`, undefined, signal));
				return toolResult([
					`${repo.full}/${branch}`,
					`Status checks required: ${value.enable_status_check === true ? "yes" : "no"}`,
					`Approvals required: ${number(value.required_approvals) ?? 0}`,
					`Dismiss stale approvals: ${value.dismiss_stale_approvals === true ? "yes" : "no"}`,
					`Protected file patterns: ${Array.isArray(value.file_patterns) && value.file_patterns.length ? value.file_patterns.join(", ") : "(none)"}`,
				].join("\n"), { repo: repo.full, branch, requiredApprovals: value.required_approvals, statusChecks: value.enable_status_check });
			}

			case "repo-file": {
				const filePath = params.filePath?.trim();
				if (!filePath) throw new Error("repo-file requires `filePath`.");
				const maxChars = params.maxChars ?? 12_000;
				if (!Number.isInteger(maxChars) || maxChars < 1 || maxChars > 50_000) {
					throw new Error("maxChars must be an integer from 1 to 50000.");
				}
				const ref = params.ref?.trim();
				const encodedPath = encodePathSegments(filePath);
				const value = await api("GET", `${path}/contents/${encodedPath}${query({ ref })}`, undefined, signal);

				if (Array.isArray(value)) {
					return toolResult(
						lineList(value, (entry) => `${string(entry.type, "?")} ${number(entry.size) ?? 0} ${string(entry.path, "?")}`, `Directory ${filePath} is empty.`),
						{ repo: repo.full, filePath, ref: ref || "(default)", type: "directory", count: value.length },
					);
				}

				const file = object(value);
				const encoding = string(file.encoding);
				const rawContent = string(file.content).replace(/\n/g, "");
				let decoded = "";
				if (encoding === "base64" && rawContent) {
					decoded = Buffer.from(rawContent, "base64").toString("utf8");
				} else {
					decoded = string(file.content);
				}
				const truncated = decoded.length > maxChars;
				const text = decoded.slice(0, maxChars);
				const header = `${string(file.path, filePath)} @ ${ref || string(file.sha, "default")}`;
				return toolResult(`${header}\n\n${text}${truncated ? "\n\n[truncated]" : ""}`, {
					repo: repo.full,
					filePath: string(file.path, filePath),
					ref: ref || file.sha || "(default)",
					sha: file.sha,
					size: file.size,
					truncated,
				});
			}

			default: {
				const exhaustive: never = params.action;
				throw new Error(`Unknown action: ${String(exhaustive)}`);
			}
		}
	},
});

const forgejoReviewTool = defineTool({
	name: "forgejo_review",
	label: "Forgejo reviews",
	description:
		"Deterministic Forgejo pull-request review operations: list reviews, inspect inline comments, reply inline, create/submit reviews, or delete pending reviews.",
	promptSnippet: "Inspect and manage Forgejo pull-request reviews without writing API scripts",
	parameters: reviewParameters,
	async execute(_toolCallId, params, signal, _onUpdate, ctx: ForgejoContext) {
		const repo = resolveRepo(params.repo, ctx.cwd);
		const path = repoPath(repo);
		const prNumber = requiredNumber(params.number, "number");
		const page = params.page ?? 1;
		const limit = limitValue(params.limit);
		if (!Number.isInteger(page) || page < 1) throw new Error("page must be a positive integer.");

		switch (params.action) {
			case "review-list": {
				const reviews = (await api("GET", `${path}/pulls/${prNumber}/reviews${query({ page, limit })}`, undefined, signal, "review")) as unknown[];
				return toolResult(lineList(reviews, (review) => {
					const state = string(review.state, "PENDING");
					const body = string(review.body).replace(/\s+/g, " ").trim();
					return `${number(review.id) ?? "?"} [${state}] ${user(review.user)}${review.commit_id ? ` @${shortSha(review.commit_id)}` : ""}${body ? `: ${body}` : ""}`;
				}, `No reviews on PR #${prNumber}.`), { number: prNumber, count: reviews.length });
			}

			case "review-comments": {
				const reviewId = requiredNumber(params.reviewId, "reviewId");
				const comments = (await api("GET", `${path}/pulls/${prNumber}/reviews/${reviewId}/comments`, undefined, signal, "review")) as unknown[];
				return toolResult(lineList(comments, (item) => {
					const comment = object(item);
					return `${number(comment.id) ?? "?"} ${user(comment.user)} [${inlineLocation(comment)}]: ${string(comment.body).replace(/\s+/g, " ").trim()}`;
				}, `No inline review comments on review ${reviewId} of PR #${prNumber}.`), { number: prNumber, reviewId, count: comments.length });
			}

			case "review-inline-list": {
				const reviews = (await api("GET", `${path}/pulls/${prNumber}/reviews${query({ page, limit })}`, undefined, signal, "review")) as unknown[];
				const lines: string[] = [];
				for (const reviewValue of reviews) {
					const review = object(reviewValue);
					const reviewId = number(review.id);
					if (!reviewId) continue;
					const comments = (await api("GET", `${path}/pulls/${prNumber}/reviews/${reviewId}/comments`, undefined, signal, "review")) as unknown[];
					for (const commentValue of comments) {
						const comment = object(commentValue);
						lines.push(`r${reviewId}/c${number(comment.id) ?? "?"} ${user(comment.user)} [${inlineLocation(comment)}]: ${string(comment.body).replace(/\s+/g, " ").trim()}`);
					}
				}
				return toolResult(lines.length ? lines.join("\n") : `No inline review comments on PR #${prNumber}.`, {
					number: prNumber,
					page,
					reviewCount: reviews.length,
					count: lines.length,
				});
			}

			case "review-create": {
				if (params.comments?.length === 0) throw new Error("comments must contain at least one inline comment when provided.");
				if (!params.body?.trim() && !params.comments?.length) {
					throw new Error("review-create requires non-empty `body` or at least one inline comment.");
				}
				const review: JsonObject = { body: params.body ?? "" };
				if (params.sha?.trim()) review.commit_id = params.sha;
				if (params.event) review.event = params.event;
				if (params.comments?.length) review.comments = params.comments.map(reviewCommentPayload);
				const created = object(await api("POST", `${path}/pulls/${prNumber}/reviews`, review, signal, "review"));
				return toolResult(`Created review ${number(created.id) ?? "?"} on PR #${prNumber}.`, {
					number: prNumber,
					reviewId: created.id,
					state: created.state,
					commentCount: params.comments?.length ?? 0,
				});
			}

			case "review-submit": {
				const reviewId = requiredNumber(params.reviewId, "reviewId");
				if (!params.event) throw new Error("review-submit requires `event`.");
				const submitted = object(await api("POST", `${path}/pulls/${prNumber}/reviews/${reviewId}`, { body: params.body ?? "", event: params.event }, signal, "review"));
				return toolResult(`Submitted review ${reviewId} on PR #${prNumber} as ${params.event}.`, { number: prNumber, reviewId, state: submitted.state ?? params.event });
			}

			case "review-comment-reply": {
				const reviewId = requiredNumber(params.reviewId, "reviewId");
				const commentId = requiredNumber(params.commentId, "commentId");
				if (!params.body?.trim()) throw new Error("review-comment-reply requires non-empty `body`.");
				const target = object(await api("GET", `${path}/pulls/${prNumber}/reviews/${reviewId}/comments/${commentId}`, undefined, signal, "review"));
				const targetPath = string(target.path);
				if (!targetPath) throw new Error(`Inline review comment ${commentId} has no path; cannot post an inline reply.`);

				const newPosition = number(target.position);
				const oldPosition = number(target.original_position);
				const reply: JsonObject = { body: params.body, path: targetPath };
				if (newPosition && newPosition > 0) {
					reply.new_position = newPosition;
				} else if (oldPosition && oldPosition > 0) {
					reply.old_position = oldPosition;
				} else {
					throw new Error(`Inline review comment ${commentId} has no usable line position.`);
				}

				const created = object(await api("POST", `${path}/pulls/${prNumber}/reviews/${reviewId}/comments`, reply, signal, "review"));
				return toolResult(`Added inline reply ${number(created.id) ?? "?"} on review ${reviewId} (source comment ${commentId}).`, {
					number: prNumber,
					reviewId,
					commentId,
					replyId: created.id,
					location: inlineLocation(target),
				});
			}

			case "review-delete": {
				const reviewId = requiredNumber(params.reviewId, "reviewId");
				await api("DELETE", `${path}/pulls/${prNumber}/reviews/${reviewId}`, undefined, signal, "review");
				return toolResult(`Deleted pending review ${reviewId} from PR #${prNumber}.`, { number: prNumber, reviewId });
			}

			default: {
				const exhaustive: never = params.action;
				throw new Error(`Unknown action: ${String(exhaustive)}`);
			}
		}
	},
});

export default function (pi: ExtensionAPI) {
	pi.registerTool(forgejoPullRequestTool);
	pi.registerTool(forgejoIssueTool);
	pi.registerTool(forgejoReviewTool);
	pi.registerTool(forgejoRepositoryTool);
}
