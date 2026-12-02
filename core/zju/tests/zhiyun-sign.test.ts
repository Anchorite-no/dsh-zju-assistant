import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { signPlayback } from "../lib/zhiyun/client.ts";
import { Transfer, downloadFile } from "../lib/zhiyun/download.ts";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const user = { id: "1001", tenantId: "112" };

test("回放地址带上播放签名 t=<userId>-<秒>-md5(路径+userId+tenantId+秒)", () => {
  const now = 1_764_600_000_123, ts = Math.floor(now / 1000);
  const signed = new URL(signPlayback("https://vod.cmc.zju.edu.cn/a/b/lesson.mp4?auth_key=x", user, now));
  const expected = createHash("md5").update("/a/b/lesson.mp4" + user.id + user.tenantId + ts).digest("hex");
  assert.equal(signed.searchParams.get("t"), `${user.id}-${ts}-${expected}`);
  assert.equal(signed.searchParams.get("auth_key"), "x");
  // 重签换掉旧的 t，不叠加。
  const again = new URL(signPlayback(signed.href, user, now + 5000));
  assert.equal(again.searchParams.getAll("t").length, 1);
  assert.match(again.searchParams.get("t")!, new RegExp(`^${user.id}-${ts + 5}-`));
});

test("别的主机和不是视频的文件不签", () => {
  for (const url of [
    "https://classroom.zju.edu.cn/x/lesson.mp4",
    "https://resource.cmc.zju.edu.cn/slides/page1.jpg",
    "https://yjapi.cmc.zju.edu.cn/courseapi/v3/a.m3u8",
  ]) assert.equal(signPlayback(url, user), url);
  assert.match(signPlayback("https://resource.cmc.zju.edu.cn/v/a.M3U8", user), /[?&]t=1001-/);
});

test("Transfer 每次请求前重新签名，重试也换新签名", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "zhiyun-sign-"));
  try {
    const seen: string[] = []; let calls = 0;
    const transfer = new Transfer({
      retries: 1,
      sign: url => `${url}${url.includes("?") ? "&" : "?"}t=attempt${++calls}`,
      transfer: (async (input: string | URL | Request) => {
        seen.push(String(input));
        if (seen.length === 1) return new Response("busy", { status: 503 });
        return new Response("video-bytes", { status: 200, headers: { "content-length": "11" } });
      }) as typeof fetch,
    });
    const out = path.join(dir, "lesson.mp4");
    await downloadFile(transfer, "https://vod.cmc.zju.edu.cn/a/lesson.mp4", { out, resume: false });
    // 每个请求都是现签的、互不相同；503 之后的重试也换了新签名。
    assert.ok(seen.length >= 2);
    assert.deepEqual(seen, seen.map((_, i) => `https://vod.cmc.zju.edu.cn/a/lesson.mp4?t=attempt${i + 1}`));
    assert.equal(await readFile(out, "utf8"), "video-bytes");
  } finally { await rm(dir, { recursive: true, force: true }); }
});
