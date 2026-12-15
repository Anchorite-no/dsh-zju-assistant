import { test } from "node:test";
import assert from "node:assert/strict";
import { LabCourse, termOf } from "../lib/lab/index.ts";
import { labCommands } from "../lib/lab/cli.ts";

function gradeClient(rows: unknown): LabCourse {
  return Object.assign(Object.create(LabCourse.prototype), {
    username: "student",
    currentTerm: async () => ({ id: 5 }),
    terms: async () => [{ name: "2025-2026学年春夏学期", id: 4 }],
    async call(path: string, query: { uid: string; termId: number }, method = "GET") {
      assert.equal(path, "/api/teacher/evaluates/studentfull");
      assert.equal(method, "GET");
      assert.equal(query.uid, "student");
      assert.equal(query.termId, 5);
      return rows;
    },
  });
}

const report = { course_name: "实验课", lab_name: "实验", teacher_name: "教师", select_week: "2" };

test("实验成绩区分零分、空值和小数，按实验序号排序，往期可用学期名称匹配", async () => {
  const client = gradeClient([
    { ...report, select_week: 10, score: "95.5" }, { ...report, score: 0 },
    { ...report, select_week: 3, score: null }, { ...report, select_week: 4, score: " " },
  ]);
  const rows = await client.myGrades();
  assert.deepEqual(rows.map(r => [r.sequence, r.score, r.status]), [
    ["2", 0, "已评分"], ["3", null, "未出分"], ["4", null, "未出分"], ["10", 95.5, "已评分"],
  ]);
  assert.equal(await termOf(client, "2025-2026春夏"), 4);
  assert.deepEqual(await gradeClient([]).myGrades(), []);
  assert.deepEqual(Object.keys(labCommands.grades!.options!), ["term"]);
});

test("成绩响应不完整或分数不合法时报告 BAD_RESPONSE，不把异常当作未出分", async () => {
  for (const rows of [null, {}, [null], [report], ...[-1, 101, "未提交", true, {}].map(score => [{ ...report, score }])]) {
    await assert.rejects(gradeClient(rows).myGrades(), { code: "BAD_RESPONSE" });
  }
});
