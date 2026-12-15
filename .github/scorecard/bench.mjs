#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createCipheriv, createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, arch as osArch, release, tmpdir } from "node:os";
import { dirname, join } from "node:path";

const env = process.env;
const scratch = join(env.RUNNER_TEMP ?? tmpdir(), "ci-scorecard");
const OUT = env.CI_SCORECARD_OUT ?? join(scratch, "rows.jsonl");
const STAMPS = join(scratch, "stamps.json");
const META_FILE = join(scratch, "machine.json");
const GIB = 1024 ** 3;
const PAYLOAD_FILE_BYTES = 8 * 1024 ** 2;

function flag(args, name) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}
function need(args, name) {
  const v = flag(args, name);
  if (!v) throw new Error(`--${name} is required`);
  return v;
}
function sh(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 ** 2, ...opts });
  if (opts.check !== false && res.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} failed (exit ${res.status}): ${res.stderr || res.error?.message || ""}`);
  }
  return res;
}

function detectMachine() {
  if (existsSync(META_FILE)) return JSON.parse(readFileSync(META_FILE, "utf8"));
  let cpuModel = "unknown";
  let physicalCores = null;
  let siblings = null;
  try {
    const cpuinfo = readFileSync("/proc/cpuinfo", "utf8");
    cpuModel = /model name\s*:\s*(.+)/.exec(cpuinfo)?.[1]?.trim() ?? cpuModel;
    const pc = /cpu cores\s*:\s*(\d+)/.exec(cpuinfo)?.[1];
    const sib = /siblings\s*:\s*(\d+)/.exec(cpuinfo)?.[1];
    if (pc) physicalCores = Number(pc);
    if (sib) siblings = Number(sib);
  } catch {}
  let lscpuCoresPerSocket = null;
  let lscpuThreadsPerCore = null;
  let lscpuSockets = null;
  try {
    const out = sh("lscpu", [], { check: false }).stdout ?? "";
    const cps = /Core\(s\) per socket:\s*(\d+)/.exec(out)?.[1];
    const tpc = /Thread\(s\) per core:\s*(\d+)/.exec(out)?.[1];
    const sock = /Socket\(s\):\s*(\d+)/.exec(out)?.[1];
    if (cps) lscpuCoresPerSocket = Number(cps);
    if (tpc) lscpuThreadsPerCore = Number(tpc);
    if (sock) lscpuSockets = Number(sock);
    if (lscpuCoresPerSocket && lscpuSockets) physicalCores = lscpuCoresPerSocket * lscpuSockets;
  } catch {}

  let memMiB = null;
  try {
    const mem = readFileSync("/proc/meminfo", "utf8");
    const kb = /MemTotal:\s*(\d+)\s*kB/.exec(mem)?.[1];
    if (kb) memMiB = Math.round(Number(kb) / 1024);
  } catch {}

  let instanceType = null;
  let az = null;
  let lifecycle = null;
  let amiId = null;
  let cloud = "unknown";
  // AWS IMDSv2
  try {
    const tokRes = sh(
      "curl",
      ["-fsS", "--max-time", "1", "-X", "PUT", "http://169.254.169.254/latest/api/token", "-H", "X-aws-ec2-metadata-token-ttl-seconds: 60"],
      { check: false },
    );
    const token = tokRes.status === 0 ? tokRes.stdout.trim() : "";
    if (token) {
      cloud = "aws";
      const getMeta = (p) => {
        const r = sh(
          "curl",
          ["-fsS", "--max-time", "1", "-H", `X-aws-ec2-metadata-token: ${token}`, `http://169.254.169.254/latest/meta-data/${p}`],
          { check: false },
        );
        return r.status === 0 ? r.stdout.trim() : null;
      };
      instanceType = getMeta("instance-type");
      az = getMeta("placement/availability-zone");
      lifecycle = getMeta("instance-life-cycle");
      amiId = getMeta("ami-id");
    }
  } catch {}
  // Azure IMDS (GitHub-hosted runners)
  if (!instanceType) {
    try {
      const r = sh(
        "curl",
        ["-fsS", "--max-time", "1", "-H", "Metadata:true", "http://169.254.169.254/metadata/instance/compute?api-version=2021-02-01"],
        { check: false },
      );
      if (r.status === 0 && r.stdout.trim().startsWith("{")) {
        const j = JSON.parse(r.stdout);
        cloud = "azure";
        instanceType = j.vmSize ?? null;
        az = j.location ?? null;
        lifecycle = "github-hosted";
      }
    } catch {}
  }

  let diskBacking = null;
  try {
    const ws = env.GITHUB_WORKSPACE || process.cwd();
    const fm = sh("findmnt", ["-J", "-T", ws, "-o", "TARGET,SOURCE,FSTYPE,OPTIONS"], { check: false });
    if (fm.status === 0) diskBacking = JSON.parse(fm.stdout)?.filesystems?.[0] ?? null;
  } catch {}

  let cacheBackend = "github-default";
  const cacheUrl = env.ACTIONS_CACHE_URL || env.ACTIONS_RESULTS_URL || "";
  if (cacheUrl) {
    try {
      const u = new URL(cacheUrl);
      cacheBackend = u.hostname === "127.0.0.1" || u.hostname === "localhost" ? `local-proxy:${u.port || "80"}` : u.hostname;
    } catch {
      cacheBackend = "set-unparseable";
    }
  }

  const meta = {
    vcpus: availableParallelism(),
    arch: osArch() === "x64" ? "x64" : osArch(),
    cpu_model: cpuModel,
    physical_cores: physicalCores,
    threads_per_core: lscpuThreadsPerCore,
    siblings,
    mem_mib: memMiB,
    kernel: release(),
    cloud,
    instance_type: instanceType,
    az,
    lifecycle,
    ami_id: amiId,
    runner_name: env.RUNNER_NAME ?? null,
    image_os: env.ImageOS ?? null,
    image_version: env.ImageVersion ?? null,
    disk_backing: diskBacking,
    cache_backend: cacheBackend,
  };
  mkdirSync(scratch, { recursive: true });
  writeFileSync(META_FILE, JSON.stringify(meta, null, 2));
  return meta;
}

function makeRow(metric, unit, value, extra = {}) {
  const m = detectMachine();
  const repo = env.GITHUB_REPOSITORY ?? "";
  const runId = env.GITHUB_RUN_ID ?? "0";
  const attempt = Number(env.GITHUB_RUN_ATTEMPT ?? "1");
  return {
    schema: "ci-scorecard-raw/1",
    wave: env.SCORECARD_WAVE ?? "baseline",
    pair_id: env.SCORECARD_PAIR_ID ?? "",
    side: env.CI_SCORECARD_SIDE ?? "",
    label: env.CI_SCORECARD_LABEL ?? "",
    repo,
    run_id: runId,
    run_attempt: attempt,
    run_url: repo && runId ? `https://github.com/${repo}/actions/runs/${runId}` : "",
    job_name: env.GITHUB_JOB ?? "",
    date: new Date().toISOString().slice(0, 10),
    measured_at: new Date().toISOString(),
    metric,
    unit,
    value,
    vcpus: m.vcpus,
    arch: m.arch,
    cpu_model: m.cpu_model,
    physical_cores: m.physical_cores,
    instance_type: m.instance_type,
    az: m.az,
    lifecycle: m.lifecycle,
    ami_id: m.ami_id ?? null,
    kernel: m.kernel,
    cache_backend: m.cache_backend,
    ...extra,
  };
}

function record(rows) {
  mkdirSync(dirname(OUT), { recursive: true });
  appendFileSync(OUT, rows.map((r) => `${JSON.stringify(r)}\n`).join(""));
  for (const r of rows) console.log(`[scorecard] ${r.metric} = ${r.value} ${r.unit}`);
}

const secFromNs = (ns) => Math.round(Number(ns) / 1e6) / 1e3;

function readStamps() {
  try {
    return JSON.parse(readFileSync(STAMPS, "utf8"));
  } catch {
    return {};
  }
}

function cmdMeta() {
  const m = detectMachine();
  console.log(JSON.stringify(m, null, 2));
  if (m.vcpus !== 4 || m.arch !== "x64") {
    throw new Error(`Expected 4 vCPU x64 runner, got ${m.vcpus} vCPU ${m.arch}`);
  }
}

function cmdTime(args) {
  const sep = args.indexOf("--");
  const metric = args[0];
  const unit = flag(args.slice(0, sep), "unit") ?? "s";
  const cwd = flag(args.slice(0, sep), "cwd");
  if (!metric || sep < 0 || sep === args.length - 1) {
    throw new Error("usage: time <metric> [--cwd DIR] [--unit s] -- CMD [ARG...]");
  }
  const [cmd, ...cmdArgs] = args.slice(sep + 1);
  const t0 = process.hrtime.bigint();
  const res = spawnSync(cmd, cmdArgs, { cwd, stdio: "inherit" });
  const wall = secFromNs(process.hrtime.bigint() - t0);
  if (res.status !== 0) {
    console.error(`${cmd} failed (exit ${res.status}); ${metric} not recorded`);
    process.exit(res.status || 1);
  }
  record([makeRow(metric, unit, wall, { detail: { command: [cmd, ...cmdArgs].join(" ") } })]);
}

function cmdStamp(args) {
  const name = args[0];
  if (!name) throw new Error("usage: stamp NAME");
  const now = process.hrtime.bigint().toString();
  mkdirSync(scratch, { recursive: true });
  writeFileSync(STAMPS, JSON.stringify({ ...readStamps(), [name]: now }));
}

function cmdSpan(args) {
  const metric = args[0];
  const from = need(args, "from");
  const to = need(args, "to");
  const bytesStr = flag(args, "bytes");
  const s = readStamps();
  if (!s[from] || !s[to]) throw new Error(`missing stamps ${from}/${to}`);
  const extra = bytesStr ? { bytes: Number(bytesStr) } : {};
  record([makeRow(metric, "s", secFromNs(BigInt(s[to]) - BigInt(s[from])), extra)]);
}

function cmdSysbench(args) {
  const secs = flag(args, "seconds") ?? "20";
  const run = (threads) => {
    const out = sh("sysbench", ["cpu", "--cpu-max-prime=20000", `--threads=${threads}`, `--time=${secs}`, "run"]).stdout;
    const m = /events per second:\s*([\d.]+)/.exec(out);
    if (!m) throw new Error("sysbench printed no events per second");
    return Number(m[1]);
  };
  const n = detectMachine().vcpus;
  record([
    makeRow("cpu.single", "events/s", run(1), { detail: { threads: 1, seconds: Number(secs) } }),
    makeRow("cpu.multi", "events/s", run(n), { detail: { threads: n, seconds: Number(secs) } }),
  ]);
}

function cmdPassmark() {
  const bin = "/tmp/PerformanceTest/pt_linux";
  if (!existsSync(bin)) throw new Error(`${bin} not found`);
  const workdir = "/tmp/passmark-run";
  mkdirSync(workdir, { recursive: true });
  const n = detectMachine().vcpus;
  sh("bash", ["-c", `TERM=xterm script -q -c "${bin} -r 1 -i 2 -p ${n} -d 2" /dev/null`], { cwd: workdir, timeout: 900_000 });
  const resFile = join(workdir, "results_cpu.yml");
  if (!existsSync(resFile)) throw new Error(`${resFile} missing`);
  const text = readFileSync(resFile, "utf8");
  const single = /CPU_SINGLETHREAD:\s*([\d.]+)/.exec(text)?.[1];
  const mark = /SUMM_CPU:\s*([\d.]+)/.exec(text)?.[1];
  if (!single || !mark) throw new Error(`PassMark missing scores in:\n${text}`);
  record([
    makeRow("cpu.passmark.single", "score", Number(single), { detail: { threads: 1, version: "V11" } }),
    makeRow("cpu.passmark.multi", "score", Number(mark), { detail: { threads: n, version: "V11" } }),
  ]);
}

function cmdFio(args) {
  const dir = need(args, "dir");
  const secs = flag(args, "seconds") ?? "20";
  mkdirSync(dir, { recursive: true });
  const runFio = (name, rw, bs, iodepth, numjobs, size) => {
    const reads = rw.includes("read");
    if (reads) {
      sh("fio", [
        `--name=${name}-prep`,
        `--directory=${dir}`,
        "--ioengine=libaio",
        "--direct=1",
        "--bs=1M",
        "--iodepth=32",
        `--size=${size}`,
        `--numjobs=${numjobs}`,
        "--rw=write",
        "--fallocate=none",
        "--refill_buffers=1",
        "--end_fsync=1",
        `--filename_format=${name}.$jobnum`,
      ]);
    }
    const fioArgs = [
      `--name=${name}`,
      `--directory=${dir}`,
      "--ioengine=libaio",
      "--direct=1",
      `--bs=${bs}`,
      `--iodepth=${iodepth}`,
      `--numjobs=${numjobs}`,
      `--size=${size}`,
      `--rw=${rw}`,
      "--time_based",
      "--ramp_time=2",
      `--runtime=${secs}`,
      "--group_reporting=1",
      "--output-format=json",
      `--filename_format=${name}.$jobnum`,
    ];
    if (reads) fioArgs.push("--allow_file_create=0", "--readonly");
    const out = sh("fio", fioArgs).stdout;
    const job = JSON.parse(out).jobs?.[0]?.[reads ? "read" : "write"];
    const iops = Math.round(job.iops * 10) / 10;
    const mbps = Math.round((job.bw_bytes / 1e6) * 10) / 10;
    const mibps = Math.round((job.bw_bytes / 2 ** 20) * 10) / 10;
    const p99us = job.clat_ns?.percentile?.["99.000000"]
      ? Math.round((job.clat_ns.percentile["99.000000"] / 1000) * 10) / 10
      : null;
    for (let j = 0; j < numjobs; j++) rmSync(join(dir, `${name}.${j}`), { force: true });
    return { iops, mbps, mibps, p99us };
  };

  const rows = [];
  // PR #1913 exact 1-job suite
  const r1 = runFio("rr1", "randread", "4k", 32, 1, "1G");
  rows.push(makeRow("disk.randread_iops", "IOPS", r1.iops, { detail: { rw: "randread", bs: "4k", iodepth: 32, numjobs: 1, mbps: r1.mbps, p99us: r1.p99us } }));
  rows.push(makeRow("disk.randread_mbps", "MB/s", r1.mbps, { detail: { rw: "randread", bs: "4k", iodepth: 32, numjobs: 1 } }));
  const w1 = runFio("rw1", "randwrite", "4k", 32, 1, "1G");
  rows.push(makeRow("disk.randwrite_iops", "IOPS", w1.iops, { detail: { rw: "randwrite", bs: "4k", iodepth: 32, numjobs: 1, mbps: w1.mbps, p99us: w1.p99us } }));
  rows.push(makeRow("disk.randwrite_mbps", "MB/s", w1.mbps, { detail: { rw: "randwrite", bs: "4k", iodepth: 32, numjobs: 1 } }));
  const sr1 = runFio("sr1", "read", "1M", 8, 1, "1G");
  rows.push(makeRow("disk.seqread_mbps", "MB/s", sr1.mbps, { detail: { rw: "read", bs: "1M", iodepth: 8, numjobs: 1, mibps: sr1.mibps } }));
  const sw1 = runFio("sw1", "write", "1M", 8, 1, "1G");
  rows.push(makeRow("disk.seqwrite_mbps", "MB/s", sw1.mbps, { detail: { rw: "write", bs: "1M", iodepth: 8, numjobs: 1, mibps: sw1.mibps } }));
  // RunsOn exact 4-job random read/write suite
  const r4 = runFio("rr4", "randread", "4k", 32, 4, "1G");
  rows.push(makeRow("disk.runson.randread_iops", "IOPS", r4.iops, { detail: { rw: "randread", bs: "4k", iodepth: 32, numjobs: 4, mibps: r4.mibps, p99us: r4.p99us } }));
  rows.push(makeRow("disk.runson.randread_mbps", "MB/s", r4.mbps, { detail: { rw: "randread", bs: "4k", iodepth: 32, numjobs: 4, mibps: r4.mibps } }));
  const w4 = runFio("rw4", "randwrite", "4k", 32, 4, "1G");
  rows.push(makeRow("disk.runson.randwrite_iops", "IOPS", w4.iops, { detail: { rw: "randwrite", bs: "4k", iodepth: 32, numjobs: 4, mibps: w4.mibps, p99us: w4.p99us } }));
  rows.push(makeRow("disk.runson.randwrite_mbps", "MB/s", w4.mbps, { detail: { rw: "randwrite", bs: "4k", iodepth: 32, numjobs: 4, mibps: w4.mibps } }));
  record(rows);
}

function cmdPayload(args) {
  const dir = need(args, "dir");
  const bytes = Number(flag(args, "bytes") ?? 4 * GIB);
  if (bytes % PAYLOAD_FILE_BYTES) throw new Error(`--bytes must be a multiple of ${PAYLOAD_FILE_BYTES}`);
  mkdirSync(dir, { recursive: true });
  const files = [];
  const zero = Buffer.alloc(PAYLOAD_FILE_BYTES);
  for (let i = 0; i < bytes / PAYLOAD_FILE_BYTES; i++) {
    const name = `part-${String(i).padStart(4, "0")}.bin`;
    let data;
    if (i % 2 === 0) {
      const key = createHash("sha256").update(`ci-scorecard payload ${i}`).digest();
      data = createCipheriv("aes-256-ctr", key, Buffer.alloc(16)).update(zero);
    } else {
      const line = Buffer.from(`file ${i}: {"name":"pkg-${i}","version":"1.0.${i}","files":["index.js","README.md"]}\n`);
      data = Buffer.alloc(PAYLOAD_FILE_BYTES);
      for (let o = 0; o < PAYLOAD_FILE_BYTES; o += line.length) {
        line.copy(data, o, 0, Math.min(line.length, PAYLOAD_FILE_BYTES - o));
      }
    }
    writeFileSync(join(dir, name), data);
    files.push({ name, sha256: createHash("sha256").update(data).digest("hex") });
  }
  mkdirSync(scratch, { recursive: true });
  writeFileSync(join(scratch, "payload-manifest.json"), JSON.stringify({ bytes, files }));
  console.log(`wrote ${files.length} files, ${bytes} bytes to ${dir}`);
}

function cmdVerifyPayload(args) {
  const dir = need(args, "dir");
  const { files } = JSON.parse(readFileSync(join(scratch, "payload-manifest.json"), "utf8"));
  for (const f of files) {
    const got = createHash("sha256").update(readFileSync(join(dir, f.name))).digest("hex");
    if (got !== f.sha256) throw new Error(`${f.name}: restored bytes differ`);
  }
  console.log(`${files.length} files verified OK`);
}

function cmdRecordValue(args) {
  const metric = args[0];
  const value = Number(args[1]);
  const unit = flag(args, "unit") ?? "s";
  const detailStr = flag(args, "detail");
  const detail = detailStr ? JSON.parse(detailStr) : undefined;
  record([makeRow(metric, unit, value, detail ? { detail } : {})]);
}

const [cmd, ...args] = process.argv.slice(2);
const commands = {
  meta: cmdMeta,
  time: cmdTime,
  stamp: cmdStamp,
  span: cmdSpan,
  sysbench: cmdSysbench,
  passmark: cmdPassmark,
  fio: cmdFio,
  payload: cmdPayload,
  "verify-payload": cmdVerifyPayload,
  record: cmdRecordValue,
};
if (!cmd || !commands[cmd]) {
  console.error(`usage: bench.mjs <${Object.keys(commands).join("|")}> ...`);
  process.exit(2);
}
commands[cmd](args);
