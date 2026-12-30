import assert from "node:assert/strict";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";

const { app, newDatabase } = await loadApp("account-management-unlock", `
	export { createSession } from "./src/lib/auth/session.ts";
	export { generateApiKey } from "./src/lib/api-keys.ts";
	export { POST as dashboardCreate, GET as dashboardList } from "./src/app/api/accounts/route.ts";
	export { PATCH as dashboardUpdate } from "./src/app/api/accounts/[id]/route.ts";
	export { POST as apiCreate } from "./src/app/api/v1/accounts/route.ts";
	export { PATCH as apiUpdate } from "./src/app/api/v1/accounts/[id]/route.ts";
	export { POST as apiCreateMailbox } from "./src/app/api/v1/mailboxes/route.ts";
	export { POST as dashboardCreateMailbox } from "./extensions/plugin-app-email/src/routes/mailboxes/route.ts";
	export { POST as register } from "./src/app/api/auth/register/route.ts";
	export { registerAdminMcpTools } from "./src/lib/mcp/admin-tools.ts";
`, {
	mocks: {
		"@/lib/accounts/setup-mail": "export async function sendAccountSetupMail(){ return true; }",
	},
});

const adminKey = await app.generateApiKey();
const userKey = await app.generateApiKey();

async function fixture(t, { license = false } = {}) {
	const { env, sqlite } = await newDatabase(t, `
		INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, can_manage_users, can_manage_mailboxes, created_at) VALUES
			('admin', 'admin@example.com', 'hash', 'Admin', 'admin', 1, 1, 1, 1),
			('member', 'member@example.com', 'hash', 'Member', 'user', 0, 0, 0, 1);
		UPDATE users SET created_by_user_id = 'admin' WHERE id = 'member';
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES
			('domain-1', 'admin', 'example.com', 'manual', 'active', 1);
		${license ? "INSERT INTO license_settings (id, instance_id, plan, state, updated_at) VALUES ('default', 'inst', 'community', 'inactive', 1);" : ""}
	`);
	sqlite.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, key_sha256, scopes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
		.run("admin-key", "admin", "Admin", adminKey.prefix, adminKey.hash, adminKey.sha256, '["accounts","mailboxes"]', 1);
	sqlite.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, key_sha256, scopes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
		.run("user-key", "member", "Member", userKey.prefix, userKey.hash, userKey.sha256, '["accounts","mailboxes"]', 1);
	const runtimeEnv = { ...env, CF_TOKEN: "test-only", MAILFLARE_RUNTIME: "node", APP_URL: "https://mailflare.test" };
	globalThis.__mailflareNodeEnv = runtimeEnv;
	t.after(() => { delete globalThis.__mailflareNodeEnv; });
	t.mock.method(globalThis, "fetch", async (url) => {
		const parsed = new URL(url);
		assert.equal(parsed.origin, "https://api.cloudflare.com", "tests must never contact a real service");
		return Response.json({ success: true, result: [] });
	});
	const adminSession = await app.createSession(runtimeEnv, "admin");
	const memberSession = await app.createSession(runtimeEnv, "member");
	const json = (path, method, token, body) => new Request(`https://mailflare.test${path}`, {
		method,
		headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	return { sqlite, runtimeEnv, adminSession, memberSession, json };
}

function accountBody(overrides = {}) {
	return { username: "sam", domainId: "domain-1", password: "test-password", ...overrides };
}

test("a primary admin can create, edit, disable, change roles, set a password, and send a setup email without a license", async (t) => {
	const f = await fixture(t);
	const created = await app.dashboardCreate(f.json("/api/accounts", "POST", f.adminSession, accountBody({ resetEmail: "sam@gmail.com", sendSetupEmail: true })));
	assert.equal(created.status, 201, await created.clone().text());
	const createdBody = await created.json();
	assert.equal(createdBody.account.email, "sam@example.com");
	assert.equal(createdBody.setup.emailed, true);
	const accountId = createdBody.account.id;

	const listed = await app.dashboardList(f.json("/api/accounts", "GET", f.adminSession));
	assert.equal(listed.status, 200);
	assert.equal((await listed.json()).seats.limit, null);

	const updated = await app.dashboardUpdate(
		f.json(`/api/accounts/${accountId}`, "PATCH", f.adminSession, { name: "Samantha", role: "admin", disabled: false, canManageMailboxes: true }),
		{ params: Promise.resolve({ id: accountId }) },
	);
	assert.equal(updated.status, 200, await updated.clone().text());
	assert.equal(f.sqlite.prepare("SELECT name, role FROM users WHERE id = ?").get(accountId).name, "Samantha");
	assert.equal(f.sqlite.prepare("SELECT role FROM users WHERE id = ?").get(accountId).role, "admin");

	const disabled = await app.dashboardUpdate(
		f.json(`/api/accounts/${accountId}`, "PATCH", f.adminSession, { name: "Samantha", role: "admin", disabled: true, canManageMailboxes: true }),
		{ params: Promise.resolve({ id: accountId }) },
	);
	assert.equal(disabled.status, 200, await disabled.clone().text());
	assert.equal(f.sqlite.prepare("SELECT disabled FROM users WHERE id = ?").get(accountId).disabled, 1);

	const password = await app.apiUpdate(
		f.json(`/api/v1/accounts/${accountId}`, "PATCH", adminKey.fullKey, { name: "Samantha", role: "admin", disabled: true, canManageMailboxes: true, password: "new-password" }),
		{ params: Promise.resolve({ id: accountId }) },
	);
	assert.equal(password.status, 200, await password.clone().text());
});

test("the v1 accounts API and MCP can create accounts for an admin without a license", async (t) => {
	const f = await fixture(t);
	const apiCreated = await app.apiCreate(f.json("/api/v1/accounts", "POST", adminKey.fullKey, accountBody({ username: "apiuser" })));
	assert.equal(apiCreated.status, 201, await apiCreated.clone().text());

	const handlers = new Map();
	app.registerAdminMcpTools(
		{ registerTool: (name, _schema, handler) => handlers.set(name, handler) },
		{ keyId: "admin-key", user: { id: "admin", email: "admin@example.com", role: "admin", isPrimaryAdmin: true, canManageUsers: true }, scopes: ["accounts"], mailboxIds: [], canApproveOwnSends: false },
		"https://mailflare.test",
		`Bearer ${adminKey.fullKey}`,
	);
	const mcpCreated = await handlers.get("manage_accounts")({ action: "create", data: accountBody({ username: "mcpuser" }) });
	assert.equal(mcpCreated.isError, false, mcpCreated.content[0].text);
	const bulk = await handlers.get("bulk_create_accounts")({ accounts: [{ email: "bulk@example.com", personalEmail: "bulk@gmail.com", password: "test-password", sendSetupEmail: false }] });
	assert.equal(bulk.isError, false, bulk.content[0].text);
	assert.equal(JSON.parse(bulk.content[0].text).created, 1);
});

test("an admin can create a shared mailbox without a Team license", async (t) => {
	const f = await fixture(t);
	const response = await app.apiCreateMailbox(f.json("/api/v1/mailboxes", "POST", adminKey.fullKey, { domainId: "domain-1", localPart: "team", type: "shared", displayName: "Team" }));
	assert.equal(response.status, 201, await response.clone().text());
	assert.equal((await response.json()).type, "shared");
	assert.equal(f.sqlite.prepare("SELECT type FROM mailboxes WHERE local_part = 'team'").get().type, "shared");

	const dashboard = await app.dashboardCreateMailbox(f.json("/api/mailboxes", "POST", f.adminSession, { domainId: "domain-1", localPart: "support", type: "shared", displayName: "Support" }));
	assert.equal(dashboard.status, 200, await dashboard.clone().text());
	assert.equal(f.sqlite.prepare("SELECT type FROM mailboxes WHERE local_part = 'support'").get().type, "shared");
});

test("public registration stays closed after the first admin exists", async (t) => {
	const f = await fixture(t);
	const response = await app.register(new Request("https://mailflare.test/api/auth/register", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ username: "intruder", domain: "example.com", password: "test-password", name: "Intruder", resetEmail: "intruder@gmail.com" }),
	}));
	assert.equal(response.status, 403);
	assert.match((await response.json()).error, /Registration is closed/);
	assert.equal(f.sqlite.prepare("SELECT count(*) AS count FROM users WHERE email = 'intruder@example.com'").get().count, 0);
});

test("a non-admin cannot create accounts through the dashboard, v1 API, or MCP", async (t) => {
	const f = await fixture(t);
	const dashboard = await app.dashboardCreate(f.json("/api/accounts", "POST", f.memberSession, accountBody({ username: "from-ui" })));
	assert.equal(dashboard.status, 403);
	assert.equal(f.sqlite.prepare("SELECT count(*) AS count FROM users WHERE email = 'from-ui@example.com'").get().count, 0);

	const shared = await app.dashboardCreateMailbox(f.json("/api/mailboxes", "POST", f.memberSession, { domainId: "domain-1", localPart: "stolen", type: "shared" }));
	assert.equal(shared.status, 403);
	assert.equal(f.sqlite.prepare("SELECT count(*) AS count FROM mailboxes WHERE local_part = 'stolen'").get().count, 0);

	const api = await app.apiCreate(f.json("/api/v1/accounts", "POST", userKey.fullKey, accountBody({ username: "from-api" })));
	assert.equal(api.status, 401);
	assert.equal(f.sqlite.prepare("SELECT count(*) AS count FROM users WHERE email = 'from-api@example.com'").get().count, 0);

	const handlers = new Map();
	app.registerAdminMcpTools(
		{ registerTool: (name, _schema, handler) => handlers.set(name, handler) },
		{ keyId: "user-key", user: { id: "member", email: "member@example.com", role: "user", isPrimaryAdmin: false, canManageUsers: false }, scopes: ["accounts"], mailboxIds: [], canApproveOwnSends: false },
		"https://mailflare.test",
		`Bearer ${userKey.fullKey}`,
	);
	const mcp = await handlers.get("manage_accounts")({ action: "create", data: accountBody({ username: "from-mcp" }) });
	assert.equal(mcp.isError, true);
	const bulk = await handlers.get("bulk_create_accounts")({ accounts: [{ email: "from-bulk@example.com", personalEmail: "bulk@gmail.com", password: "test-password" }] });
	assert.equal(bulk.isError, true);
	assert.match(JSON.parse(bulk.content[0].text).error, /Permission denied/);
	assert.equal(f.sqlite.prepare("SELECT count(*) AS count FROM users WHERE email IN ('from-mcp@example.com', 'from-bulk@example.com')").get().count, 0);
});
