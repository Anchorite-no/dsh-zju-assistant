import { test } from "node:test";
import assert from "node:assert/strict";
import { createZhiyunCommands } from "../lib/zhiyun/cli.ts";
import { signPlayback, type Zhiyun } from "../lib/zhiyun/client.ts";

function commands(client: Partial<Zhiyun>) {
  return createZhiyunCommands(async () => ({ close() {}, ...client }) as Zhiyun);
}

test("查询课次资源时，目录原片和播放器的各清晰度链接都带播放签名，保留其他参数", async () => {
  const user = { id: "1001", tenantId: "112", account: "student" };
  const original = "https://resource.cmc.zju.edu.cn/old.mp4?t=old";
  const variant = "https://vod.cmc.zju.edu.cn/1920x1080.mp4?auth_key=key";
  const audio = "https://resource.cmc.zju.edu.cn/record.m4a";
  const cmd = commands({
    user: async () => user,
    async json(url) {
      if (url.endsWith("/catalogue")) return { result: { data: [{
        sub_id: 42, start_at: 1_764_600_000, type: "course_live", status: 6,
        content: { playback: { url: original }, audio_url: audio },
      }] } };
      if (url.endsWith("/get-sub-info")) return { data: { course_id: 7, sub_id: 42, playurl: { high: variant } } };
      if (url.endsWith("/get-course-detail")) return { data: { title: "课程" } };
      throw new Error("意外请求");
    },
  }).search!.children!.resources!;
  const result = await cmd.run({ course: "7", lesson: "1", kind: "video,audio" }, []) as { lessons: { resources: { url: string; kind: string }[] }[] };
  const assets = result.lessons[0]!.resources;
  assert.equal(assets.find(a => a.kind === "audio")?.url, audio);
  const videos = assets.filter(a => a.kind === "video");
  assert.equal(videos.length, 2);
  for (const [index, input] of [original, variant].entries()) {
    const { url } = videos[index]!, signed = new URL(url);
    assert.equal(signed.searchParams.getAll("t").length, 1);
    const timestamp = Number(signed.searchParams.get("t")!.split("-")[1]) * 1000;
    assert.ok(Number.isFinite(timestamp));
    assert.equal(url, signPlayback(input, user, timestamp));
  }
});

test("无效日期、倒序和 43 天范围在登录前返回 CONFIG，省略终点也检查起点", async () => {
  let opened = 0;
  const cmd = createZhiyunCommands(async () => { opened++; throw new Error("不应登录"); }).timetable!;
  for (const flags of [
    { from: "2026-13-01" }, { from: "2026-02-29" }, { from: "昨天" },
    { from: "2026-01-01", to: "2026-00-05" }, { from: "2026-01-02", to: "2026-01-01" },
    { from: "2026-01-01", to: "2026-02-12" },
  ]) await assert.rejects(cmd.run(flags, []), { code: "CONFIG" });
  assert.equal(opened, 0);
});

test("智云课表按北京时间周一到周日查询，day 参数跨年，首尾都包含，去重并过滤范围外课次", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2025-12-28T16:05:00Z") });
  const days: string[] = [];
  const lesson = (sub_id: number, date: string) => {
    const start = Date.parse(date + "T08:00:00+08:00") / 1000;
    return { course_id: 123, sub_id, course_begin: start, course_over: start + 2700, title: "课", room_name: "教室", realname: "老师" };
  };
  const cmd = commands({
    async json(url, query) {
      assert.ok(url.endsWith("/get-my-course-day"));
      assert.deepEqual(Object.keys(query!), ["day"]);
      days.push(String(query!.day));
      return { list: [{ course: [lesson(3, "2026-01-05"), lesson(2, "2026-01-04"), lesson(1, "2025-12-29")] }] };
    },
  }).timetable!;
  assert.deepEqual(await cmd.run({}, []), {
    from: "2025-12-29", to: "2026-01-04", count: 2,
    lessons: ["2025-12-29", "2026-01-04"].map(date => ({ date, start: "08:00", end: "08:45", course: "课", courseId: "123", teacher: "老师", room: "教室" })),
  });
  assert.deepEqual(days, ["2025-12-29", "2025-12-30", "2025-12-31", "2026-01-01", "2026-01-02", "2026-01-03", "2026-01-04"]);
  days.length = 0;
  await cmd.run({ from: "2026-01-01", to: "2026-02-11" }, []);
  assert.equal(days.length, 42);
  assert.equal(days.at(-1), "2026-02-11");
});
