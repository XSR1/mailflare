#!/usr/bin/env node
/**
 * Released email-plugin tests still assert Paymug license gates. This installation
 * unlocks those features, so rewrite the two assertions after plugins are fetched.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { pluginFolders } from "./plugin-dirs.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function rewrite(file, replacements) {
	if (!existsSync(file)) return;
	let text = readFileSync(file, "utf8");
	let changed = false;
	for (const [from, to] of replacements) {
		if (text.includes(from)) {
			text = text.replaceAll(from, to);
			changed = true;
		}
	}
	if (changed) writeFileSync(file, text);
}

for (const { name, directory } of pluginFolders(root)) {
	if (name !== "plugin-app-email") continue;
	rewrite(join(directory, "tests", "mailbox-settings-management.test.mjs"), [
		[
			`test("administrative mailbox settings preserve the account license requirement", async t => {
	for (const plan of ["community", "pro"]) {
		const f = await fixture(t, plan);
		assert.equal((await f.read("primary", "m-sam")).status, plan === "pro" ? 200 : 404);
		assert.equal((await f.patch("primary", "m-sam", { displayName: "Licensed" })).status, plan === "pro" ? 200 : 404);
		assert.equal((await f.patch("sam", "m-sales", { displayName: "My Sales" })).status, 200);
	}
});`,
			`test("administrative mailbox settings stay available without a stored license", async t => {
	for (const plan of ["community", "pro"]) {
		const f = await fixture(t, plan);
		assert.equal((await f.read("primary", "m-sam")).status, 200);
		assert.equal((await f.patch("primary", "m-sam", { displayName: "Licensed" })).status, 200);
		assert.equal((await f.patch("sam", "m-sales", { displayName: "My Sales" })).status, 200);
	}
});`,
		],
	]);
	rewrite(join(directory, "tests", "messages-route-performance.test.mjs"), [
		[
			`test("missing, disabled, private, invalid grants and inactive sharing remain inaccessible", async (t) => {
	const f = await fixture(t);
	for (const mailbox of ["missing", "disabled", "private"]) {
		assert.equal((await GET(request(\`mailboxId=\${mailbox}\`))).status, 404);
	}
	f.database.db.exec("UPDATE mailbox_access SET permission = 'invalid'");
	assert.equal((await GET(request("mailboxId=shared"))).status, 404);
	f.database.db.exec("UPDATE mailbox_access SET permission = 'read_only'; UPDATE license_settings SET state = 'inactive'");
	assert.equal((await GET(request("mailboxId=shared"))).status, 404);`,
			`test("missing, disabled, private and invalid grants remain inaccessible", async (t) => {
	const f = await fixture(t);
	for (const mailbox of ["missing", "disabled", "private"]) {
		assert.equal((await GET(request(\`mailboxId=\${mailbox}\`))).status, 404);
	}
	f.database.db.exec("UPDATE mailbox_access SET permission = 'invalid'");
	assert.equal((await GET(request("mailboxId=shared"))).status, 404);
	assert.equal(f.started.length, 0, "denied requests never load mail or enrichment");
	f.database.db.exec("UPDATE mailbox_access SET permission = 'read_only'; UPDATE license_settings SET state = 'inactive'");
	assert.equal((await GET(request("mailboxId=shared"))).status, 200);`,
		],
		[
			`	assert.equal((await GET(request("mailboxId=shared"))).status, 200);
	assert.equal(f.started.length, 0, "denied requests never load mail or enrichment");`,
			`	assert.equal((await GET(request("mailboxId=shared"))).status, 200);`,
		],
	]);
}
