import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeDashboardSecret, loadDashboardSecret } from "../../src/infrastructure/dashboard/secret.ts";

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "dash-secret-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("loadDashboardSecret", () => {
  test("the first boot makes the file, mode 0600, with a long random token, and later boots read the same one", () => {
    const path = join(tmp(), "nested", "dashboard-secret");
    const first = loadDashboardSecret(path);
    expect(first).toMatchObject({ ok: true, created: true });
    if (!first.ok) throw new Error("unreachable");
    expect(first.secret).toMatch(/^[0-9a-f]{64}$/);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const second = loadDashboardSecret(path);
    expect(second).toEqual({ ok: true, secret: first.secret, created: false });
  });

  test("two fresh files never share a secret", () => {
    const a = loadDashboardSecret(join(tmp(), "s"));
    const b = loadDashboardSecret(join(tmp(), "s"));
    expect(a.ok && b.ok && a.secret !== b.secret).toBe(true);
  });

  test("an existing file is kept as it is, and trailing whitespace is not part of the secret", () => {
    const path = join(tmp(), "s");
    writeFileSync(path, `${"k".repeat(40)}\n`, { mode: 0o600 });
    expect(loadDashboardSecret(path)).toEqual({ ok: true, secret: "k".repeat(40), created: false });
    expect(readFileSync(path, "utf8")).toBe(`${"k".repeat(40)}\n`);
  });

  test("a file others can read is locked down to 0600", () => {
    const path = join(tmp(), "s");
    writeFileSync(path, "k".repeat(40));
    chmodSync(path, 0o644);
    expect(loadDashboardSecret(path).ok).toBe(true);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test("fail closed: an empty or short file is refused, never replaced (that would hide a truncation)", () => {
    const path = join(tmp(), "s");
    writeFileSync(path, "", { mode: 0o600 });
    const r = loadDashboardSecret(path);
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.reason).toContain("fewer than");
    writeFileSync(path, "short\n");
    expect(loadDashboardSecret(path).ok).toBe(false);
    expect(readFileSync(path, "utf8")).toBe("short\n");
  });

  test("fail closed: a path that cannot be made is a reason, not a throw", () => {
    const dir = tmp();
    writeFileSync(join(dir, "file"), "x");
    const r = loadDashboardSecret(join(dir, "file", "under", "s"));
    expect(r.ok).toBe(false);
  });

  test("fail closed: a directory where the file should be", () => {
    expect(loadDashboardSecret(tmp()).ok).toBe(false);
  });
});

describe("describeDashboardSecret", () => {
  test("the open state names the file and never the secret", () => {
    const line = describeDashboardSecret({ ok: true, secret: "TOPSECRETVALUE", created: true }, "/h/.config/jarvis/dashboard-secret");
    expect(line).toContain("/h/.config/jarvis/dashboard-secret");
    expect(line).toContain("generated just now");
    expect(line).not.toContain("TOPSECRETVALUE");
  });

  test("the closed state is one loud line naming the cause and what still works", () => {
    const line = describeDashboardSecret({ ok: false, reason: "EACCES: nope" }, "/p");
    expect(line).toContain("REFUSING every admin endpoint");
    expect(line).toContain("EACCES: nope");
    expect(line).toContain("DASHBOARD_SECRET_PATH");
    expect(line).not.toContain("\n");
  });
});
