import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";

process.env.NODE_ENV = "test";
process.env.SIMULATE_EMAILS = "true";
process.env.SUPABASE_URL = process.env.SUPABASE_URL || "https://synthetic-test.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "synthetic-service-role-key";

function buildMockReqRes(user?: any, method = "GET", path = "/") {
  const req: any = {
    method,
    path,
    headers: {},
    query: {},
    params: {},
    body: {},
    user,
  };
  const res: any = {
    statusCode: 200,
    body: null,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: any) {
      this.body = payload;
      return this;
    },
  };
  return { req, res };
}

describe("Regression: GET /api/parents RBAC and Schedule-Scoped Access", () => {
  let supabaseAdmin: any;
  let getParentsHandler: any;
  let authorizePermission: any;
  let ScheduleDataService: any;
  let inMemoryStudentStore: any[];
  let origFrom: any;
  let origListSchedules: any;

  const teacherA = { id: "t-user-a", email: "teacher.a@example.org", role: "TEACHER" as const };
  const teacherB = { id: "t-user-b", email: "teacher.b@example.org", role: "TEACHER" as const };
  const parentUser = { id: "p-user-1", email: "family.one@example.org", role: "PARENT" as const };
  const studentUser = { id: "s-user-1", email: "kid.one@example.org", role: "STUDENT" as const };
  const adminUser = { id: "a-user-1", email: "admin@example.org", role: "ADMIN" as const };

  const parentRows = [
    { id: "par-1", parent_id_code: "TGP001", name: "Family One Parent", email: "family.one@example.org", phone: "" },
    { id: "par-2", parent_id_code: "TGP002", name: "Family Two Parent", email: "family.two@example.org", phone: "" },
  ];

  const studentRows = [
    {
      id: "stu-1",
      name: "Kid One",
      student_id_code: "TGST001",
      email: "kid.one@example.org",
      parent_emails: ["family.one@example.org"],
      father_name: "Family One Parent",
      status: "ACTIVE",
    },
    {
      id: "stu-2",
      name: "Kid Two",
      student_id_code: "TGST002",
      email: "kid.two@example.org",
      parent_emails: ["family.two@example.org"],
      father_name: "Family Two Parent",
      status: "ACTIVE",
    },
  ];

  const teacherRows = [
    { id: "tch-a", user_id: "t-user-a", teacher_id_code: "TGT001", name: "Teacher Alpha", email: "teacher.a@example.org" },
    { id: "tch-b", user_id: "t-user-b", teacher_id_code: "TGT002", name: "Teacher Beta", email: "teacher.b@example.org" },
  ];

  const mockSchedules = [
    {
      id: "sch-1",
      course_id: "crs-1",
      course_name: "Math",
      teacher_id: "tch-a",
      teacher_user_id: "t-user-a",
      teacher_email: "teacher.a@example.org",
      teacher_name: "Teacher Alpha",
      students: [{ student_id: "stu-1", student_code: "TGST001", student_name: "Kid One" }],
    },
    {
      id: "sch-2",
      course_id: "crs-2",
      course_name: "Science",
      teacher_id: "tch-b",
      teacher_user_id: "t-user-b",
      teacher_email: "teacher.b@example.org",
      teacher_name: "Teacher Beta",
      students: [{ student_id: "stu-2", student_code: "TGST002", student_name: "Kid Two" }],
    },
  ];

  before(async () => {
    ({ supabaseAdmin } = await import("../supabase.js"));
    ({ getParentsHandler } = await import("./parents.js"));
    ({ authorizePermission } = await import("../middleware/authorize.js"));
    ({ ScheduleDataService } = await import("../services/scheduleDataService.js"));
    ({ inMemoryStudentStore } = await import("../services/studentService.js"));

    origFrom = supabaseAdmin.from;
    origListSchedules = ScheduleDataService.listSchedules;

    inMemoryStudentStore.length = 0;

    ScheduleDataService.listSchedules = async () => mockSchedules as any;

    supabaseAdmin.from = (table: string) => {
      const rows =
        table === "parents"
          ? parentRows
          : table === "students"
          ? studentRows
          : table === "teachers"
          ? teacherRows
          : [];

      const builder: any = {
        select: () => builder,
        order: () => Promise.resolve({ data: rows, error: null }),
        eq: (col: string, val: any) => {
          const filtered = rows.filter((r: any) => String(r[col] ?? "").toLowerCase() === String(val).toLowerCase());
          return {
            maybeSingle: () => Promise.resolve({ data: filtered[0] ?? null, error: null }),
            single: () => Promise.resolve({ data: filtered[0] ?? null, error: null }),
            then: (resolve: any) => resolve({ data: filtered, error: null }),
          };
        },
        ilike: (col: string, val: any) => {
          const filtered = rows.filter((r: any) => String(r[col] ?? "").toLowerCase() === String(val).toLowerCase());
          return {
            maybeSingle: () => Promise.resolve({ data: filtered[0] ?? null, error: null }),
            then: (resolve: any) => resolve({ data: filtered, error: null }),
          };
        },
        or: () => ({
          maybeSingle: () => Promise.resolve({ data: null, error: null }),
          then: (resolve: any) => resolve({ data: rows, error: null }),
        }),
        then: (resolve: any) => resolve({ data: rows, error: null }),
      };
      return builder;
    };
  });

  after(() => {
    supabaseAdmin.from = origFrom;
    ScheduleDataService.listSchedules = origListSchedules;
  });

  it("rejects PARENT and STUDENT tokens with 403 Forbidden (both permission guard and handler)", async () => {
    for (const user of [parentUser, studentUser]) {
      // Check routeGuard permission check ('attendance.create' replaces old 'students.view')
      const guardRes = buildMockReqRes(user);
      let nextCalled = false;
      authorizePermission("attendance.create")(guardRes.req, guardRes.res, () => {
        nextCalled = true;
      });
      assert.equal(nextCalled, false, `${user.role} must be blocked by route permission`);
      assert.equal(guardRes.res.statusCode, 403);

      // Check handler direct defense-in-depth
      const handlerRes = buildMockReqRes(user);
      await getParentsHandler(handlerRes.req, handlerRes.res);
      assert.equal(handlerRes.res.statusCode, 403, `${user.role} must receive 403 from getParentsHandler`);
    }
  });

  it("scopes TEACHER token strictly to parents of students in their own assigned schedules (never another family)", async () => {
    const { req, res } = buildMockReqRes(teacherA);
    await getParentsHandler(req, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body?.success, true);
    assert.equal(res.body?.count, 1, "Teacher A must only see 1 family (in their assigned schedule)");
    assert.equal(res.body?.data?.[0]?.email, "family.one@example.org");
    assert.equal(res.body?.data?.some((p: any) => p.email === "family.two@example.org"), false, "Teacher A must never see Family Two");

    const { req: reqB, res: resB } = buildMockReqRes(teacherB);
    await getParentsHandler(reqB, resB);

    assert.equal(resB.statusCode, 200);
    assert.equal(resB.body?.count, 1, "Teacher B must only see 1 family (in their assigned schedule)");
    assert.equal(resB.body?.data?.[0]?.email, "family.two@example.org");
    assert.equal(resB.body?.data?.some((p: any) => p.email === "family.one@example.org"), false, "Teacher B must never see Family One");
  });

  it("allows ADMIN token to see all parents across families", async () => {
    const { req, res } = buildMockReqRes(adminUser);
    await getParentsHandler(req, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body?.count, 2);
  });
});
