// アプリ全体（ミドルウェア・ルーティング・Cookie・画面の描画）を通すテスト。
// Hono を上げたときに、型や純粋ロジックのテストでは気づけない崩れを見つけるためのもの。
// R2・Gmail は対象外（wrangler dev で確認する）。
import { beforeEach, describe, expect, it } from "vitest";
import { app } from "../src/app";
import { SESSION_COOKIE } from "../src/app-env";
import type { Env } from "../src/types";
import { createUser, type UserType } from "../src/lib/auth";
import { createTestDb } from "./helpers/sqlite-d1";

const ORIGIN = "http://localhost";
const PASSWORD = "password";
const DASHBOARDS = {
  parent: "/parent/dashboard",
  grandparent: "/grandparent/dashboard",
} as const;

let env: Env;

beforeEach(() => {
  env = { DB: createTestDb() } as Env;
});

// ブラウザの代わり。Set-Cookie を覚えて次のリクエストに付ける
function browser() {
  const cookies = new Map<string, string>();
  const send = async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (cookies.size > 0) {
      headers.set("Cookie", [...cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    }
    const res = await app.request(path, { ...init, headers }, env);
    for (const line of res.headers.getSetCookie()) {
      const [pair = "", ...attrs] = line.split(";");
      const at = pair.indexOf("=");
      const name = pair.slice(0, at);
      if (attrs.some((a) => a.trim().toLowerCase() === "max-age=0")) cookies.delete(name);
      else cookies.set(name, pair.slice(at + 1));
    }
    return res;
  };
  return {
    cookies,
    get: (path: string) => send(path),
    post: (path: string, form: Record<string, string> = {}, origin: string | null = ORIGIN) =>
      send(path, {
        method: "POST",
        body: new URLSearchParams(form),
        headers: origin === null ? {} : { Origin: origin },
      }),
  };
}

async function addUser(userType: UserType, email = `${userType}@example.com`) {
  const user = await createUser(env.DB, { name: "テスト", email, password: PASSWORD, userType });
  if (!user) throw new Error("テスト用ユーザーを作れませんでした");
  return user;
}

async function loggedIn(userType: UserType) {
  const user = await addUser(userType);
  const b = browser();
  await b.post("/login", { email: user.email, password: PASSWORD });
  expect(b.cookies.has(SESSION_COOKIE)).toBe(true);
  return b;
}

function expectRedirect(res: Response, location: string) {
  expect(res.status).toBe(302);
  expect(res.headers.get("Location")).toBe(location);
}

describe("ログインなしで開けるもの", () => {
  it.each(["/", "/login", "/signup", "/password_resets/new"])("%s はHTMLを返す", async (path) => {
    const res = await browser().get(path);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/html");
    expect(await res.text()).toContain("</html>");
  });

  it.each([
    ["/up", "text/plain"],
    ["/app.css", "text/css"],
    ["/app.js", "text/javascript"],
    ["/favicon.svg", "image/svg+xml"],
  ])("%s は %s を返す", async (path, type) => {
    const res = await browser().get(path);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain(type);
    // Vitest は .css の中身を空にするので、CSSだけは本文を見ない（wrangler dev で確認する）
    if (path !== "/app.css") expect((await res.text()).length).toBeGreaterThan(0);
  });
});

describe("未ログイン", () => {
  it.each([
    "/parent/dashboard",
    "/grandparent/dashboard",
    "/admin/souvenirs",
    "/photos/1",
    "/no-such-page",
  ])("%s はログイン画面へ送る", async (path) => {
    expectRedirect(await browser().get(path), "/login");
  });

  it("ログインすると、開こうとしていたページに戻る", async () => {
    const user = await addUser("parent");
    const b = browser();
    await b.get("/purchase_notifications?filter=unread");
    const res = await b.post("/login", { email: user.email, password: PASSWORD });
    expectRedirect(res, "/purchase_notifications?filter=unread");
  });
});

describe("ログイン", () => {
  it.each(["parent", "grandparent"] as const)("%s は自分のマイページが開く", async (type) => {
    const user = await addUser(type);
    const b = browser();
    expectRedirect(
      await b.post("/login", { email: user.email, password: PASSWORD }),
      DASHBOARDS[type],
    );
    const page = await b.get(DASHBOARDS[type]);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("</html>");
  });

  it("管理者は記念品の管理画面が開く", async () => {
    const b = await loggedIn("admin");
    expect((await b.get("/admin/souvenirs")).status).toBe(200);
  });

  it("セッションCookieに HttpOnly / Secure / SameSite=Lax が付く", async () => {
    const user = await addUser("parent");
    const res = await browser().post("/login", { email: user.email, password: PASSWORD });
    const cookie = res.headers.getSetCookie().find((l) => l.startsWith(`${SESSION_COOKIE}=`));
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/Secure/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
  });

  it("パスワード違いは入れず、理由が次の画面に1回だけ出る", async () => {
    const user = await addUser("parent");
    const b = browser();
    expectRedirect(await b.post("/login", { email: user.email, password: "wrong" }), "/login");
    expect(b.cookies.has(SESSION_COOKIE)).toBe(false);
    const message = "メールアドレスまたはパスワードが正しくありません";
    expect(await (await b.get("/login")).text()).toContain(message);
    expect(await (await b.get("/login")).text()).not.toContain(message);
  });

  it("ログアウトすると、もとのCookieでも入れない", async () => {
    const b = await loggedIn("parent");
    const token = b.cookies.get(SESSION_COOKIE)!;
    expectRedirect(await b.post("/logout"), "/login");
    b.cookies.set(SESSION_COOKIE, token);
    expectRedirect(await b.get("/parent/dashboard"), "/login");
  });
});

describe("ロールの境界", () => {
  it.each([
    ["parent", "/admin/souvenirs", "/parent/dashboard"],
    ["parent", "/grandparent/dashboard", "/parent/dashboard"],
    ["grandparent", "/admin/souvenirs", "/grandparent/dashboard"],
    ["grandparent", "/parent/dashboard", "/grandparent/dashboard"],
  ] as const)("%s が %s を開くと自分のマイページへ戻る", async (type, path, home) => {
    expectRedirect(await (await loggedIn(type)).get(path), home);
  });

  it("ログイン済みで存在しないページは404", async () => {
    expect((await (await loggedIn("parent")).get("/no-such-page")).status).toBe(404);
  });
});

describe("CSRF", () => {
  it.each([
    ["別サイト", "https://evil.example"],
    ["Originなし", null],
  ])("%sからの送信は403で、ログインできない", async (_label, origin) => {
    const user = await addUser("parent");
    const b = browser();
    const res = await b.post("/login", { email: user.email, password: PASSWORD }, origin);
    expect(res.status).toBe(403);
    expect(b.cookies.has(SESSION_COOKIE)).toBe(false);
  });
});

describe("フォームの登録と表示", () => {
  it("新規登録 → 子どもの登録 → マイページに名前が出る", async () => {
    const b = browser();
    const signup = await b.post("/signup", {
      name: "親",
      email: "new@example.com",
      password: PASSWORD,
      password_confirmation: PASSWORD,
    });
    expectRedirect(signup, "/parent/dashboard");
    const created = await b.post("/children", { name: "はなこ<b>", birthdate: "2020-01-02" });
    expect(created.status).toBe(302);
    const html = await (await b.get("/parent/dashboard")).text();
    // JSXのエスケープが効いていること
    expect(html).toContain("はなこ&lt;b&gt;");
    expect(html).not.toContain("はなこ<b>");
  });

  it("入力エラーは422で、入れた値が残る", async () => {
    const res = await browser().post("/signup", { name: "親", email: "bad" });
    expect(res.status).toBe(422);
    expect(await res.text()).toContain('value="bad"');
  });
});
