import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  GEO_GATE_MAX_IPS,
  defaultGeoGateState,
  normalizeGeoGateIp,
  parseGeoGateState,
  readGeoGateState,
  writeGeoGateState,
} from "../src/lib/geo-gate.ts";

async function tempFile(): Promise<{ dir: string; file: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "xbj-geo-gate-"));
  return { dir, file: path.join(dir, "geo-gate.json") };
}

test("normalizeGeoGateIp 只收精确 IPv4/IPv6", () => {
  assert.equal(normalizeGeoGateIp(" 3.41.210.119 "), "3.41.210.119");
  assert.equal(normalizeGeoGateIp("2400:3200::1"), "2400:3200::1");
  assert.equal(normalizeGeoGateIp("3.41.210.0/24"), null);
  assert.equal(normalizeGeoGateIp("example.com"), null);
  assert.equal(normalizeGeoGateIp("3.41.210.119:443"), null);
  assert.equal(normalizeGeoGateIp(""), null);
  assert.equal(normalizeGeoGateIp(null), null);
  assert.equal(normalizeGeoGateIp(123), null);
});

test("parseGeoGateState 失败方向恒为 enforce + 空名单", () => {
  assert.deepEqual(parseGeoGateState(null), defaultGeoGateState());
  assert.deepEqual(parseGeoGateState("garbage"), defaultGeoGateState());
  assert.deepEqual(parseGeoGateState([]), defaultGeoGateState());
  assert.deepEqual(parseGeoGateState({ mode: "unknown", allowIps: ["1.2.3.4/8"] }), {
    mode: "enforce",
    allowIps: [],
    updatedAt: "",
    note: "",
  });
});

test("parseGeoGateState 去重、截断与字段清洗", () => {
  const state = parseGeoGateState({
    mode: "bypass",
    allowIps: ["1.1.1.1", "1.1.1.1", "bad", " 2.2.2.2 ", "2400:3200::1"],
    updatedAt: "2026-12-30T02:00:00.000Z",
    note: "x".repeat(200),
  });
  assert.equal(state.mode, "bypass");
  assert.deepEqual(state.allowIps, ["1.1.1.1", "2.2.2.2", "2400:3200::1"]);
  assert.equal(state.updatedAt, "2026-12-30T02:00:00.000Z");
  assert.equal(state.note.length, 80);

  const many = Array.from({ length: GEO_GATE_MAX_IPS + 10 }, (_, i) => `10.0.0.${i + 1}`);
  assert.equal(parseGeoGateState({ allowIps: many }).allowIps.length, GEO_GATE_MAX_IPS);
});

test("readGeoGateState 缺文件/损坏/超限均返回默认 enforce", async () => {
  const { dir, file } = await tempFile();
  try {
    assert.deepEqual(await readGeoGateState(file), defaultGeoGateState());
    await fs.writeFile(file, "{bad json", "utf8");
    assert.deepEqual(await readGeoGateState(file), defaultGeoGateState());
    await fs.writeFile(file, `{"mode":"bypass","note":"${"x".repeat(9000)}"}`, "utf8");
    assert.deepEqual(await readGeoGateState(file), defaultGeoGateState());
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("writeGeoGateState 原子落盘并可往返读回", async () => {
  const { dir, file } = await tempFile();
  try {
    const written = await writeGeoGateState(
      { mode: "bypass", allowIps: ["3.41.210.119", "2400:3200::1"], note: "mode:bypass" },
      file
    );
    assert.equal(written.mode, "bypass");
    assert.match(written.updatedAt, /^\d{4}-\d{2}-\d{2}T/);
    const read = await readGeoGateState(file);
    assert.deepEqual(read, written);
    const entries = await fs.readdir(dir);
    assert.deepEqual(entries, ["geo-gate.json"]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
