import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { buildChatHistoryQuery, claimChatAttempt, updateChatAttempt } from "./index.ts";

const migration = readFileSync(new URL("../migrations/0014_chat_history_and_disabled_consents.sql", import.meta.url), "utf8");
const migrationsDirectory = new URL("../migrations/", import.meta.url);

function databaseAt0013() {
  const db = new DatabaseSync(":memory:");
  for (const filename of readdirSync(migrationsDirectory).filter((name) => name.endsWith(".sql") && name < "0014_chat_history_and_disabled_consents.sql").sort()) {
    db.exec(readFileSync(new URL(filename, migrationsDirectory), "utf8"));
  }
  db.exec(`
    INSERT INTO users (owner_id, email) VALUES ('owner', 'owner@example.com'), ('another-owner', 'other@example.com');
    INSERT INTO workspaces (id, owner_id, name) VALUES ('w1', 'owner', 'Workspace');
    INSERT INTO conversations (id, workspace_id, owner_id, model) VALUES
      ('c1', 'w1', 'owner', 'provider/model'), ('c2', 'w1', 'owner', 'provider/model');
  `);
  return db;
}

describe("chat history migration 0014", () => {
  it("backfills selected replies, hides legacy status rows, and clears unused consents", () => {
    const db = databaseAt0013();
    db.exec(`
      INSERT INTO messages (id, owner_id, conversation_id, role, content, created_at) VALUES
        ('u1', 'owner', 'c1', 'user', 'question 1', '2026-01-01 10:00:00'),
        ('a1', 'owner', 'c1', 'assistant', 'answer 1a', '2026-01-01 10:00:01'),
        ('a2', 'owner', 'c1', 'assistant', 'answer 1b', '2026-01-01 10:00:02'),
        ('status-expired', 'owner', 'c1', 'assistant', '筆記範圍授權已逾時；原問題未使用額外筆記脈絡。', '2026-01-01 10:00:03'),
        ('status-cancelled', 'owner', 'c1', 'assistant', '已取消擴大筆記檢索；原問題未使用額外筆記脈絡。', '2026-01-01 10:00:04'),
        ('status-used', 'owner', 'c1', 'assistant', '一次性筆記範圍授權已使用；若未收到回覆，請重新提出問題。', '2026-01-01 10:00:05'),
        ('status-sent', 'owner', 'c1', 'assistant', '筆記範圍授權已送出，無法撤回此次請求。', '2026-01-01 10:00:06'),
        ('u2', 'owner', 'c1', 'user', 'question 2', '2026-01-01 11:00:00'),
        ('a3', 'owner', 'c1', 'assistant', 'answer 2', '2026-01-01 11:00:01'),
        ('u3', 'owner', 'c1', 'user', 'question 3', '2026-01-01 12:00:00'),
        ('a4', 'owner', 'c1', 'assistant', 'answer 3 selected', '2026-01-01 12:00:01'),
        ('a5', 'owner', 'c1', 'assistant', 'answer 3 newer', '2026-01-01 12:00:02'),
        ('a-user-4', 'owner', 'c1', 'user', 'same second question', '2026-01-01 13:00:00'),
        ('z-answer-4', 'owner', 'c1', 'assistant', 'same second answer', '2026-01-01 13:00:00'),
        ('u5', 'owner', 'c1', 'user', 'owned question', '2026-01-01 14:00:00'),
        ('0-other-conv', 'owner', 'c2', 'user', 'other conversation question', '2026-01-01 14:30:00'),
        ('0-foreign', 'another-owner', 'c1', 'user', 'foreign question', '2026-01-01 15:00:00'),
        ('a6', 'owner', 'c1', 'assistant', 'owned later answer', '2026-01-01 15:00:00');
      UPDATE messages SET reply_to_message_id = 'u3' WHERE id IN ('a4', 'a5');
      UPDATE messages SET selected_reply_id = 'a4' WHERE id = 'u3';
      UPDATE messages SET selected_reply_id = 'z-answer-4' WHERE id = 'a-user-4';
      INSERT INTO context_consents (token, conversation_id, message_id, owner_id, expires_at, used_at) VALUES
        ('unused', 'c1', 'u1', 'owner', 9999999999999, NULL),
        ('used', 'c1', 'u1', 'owner', 9999999999999, '2026-01-01 12:00:00');
    `);

    db.exec(migration);

    const rows = db.prepare("SELECT id, is_control, reply_to_message_id FROM messages ORDER BY id").all();
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get("a1").reply_to_message_id).toBe("u1");
    expect(byId.get("a2").reply_to_message_id).toBe("u1");
    expect(db.prepare("SELECT selected_reply_id FROM messages WHERE id = 'u1'").get().selected_reply_id).toBe("a2");
    expect(byId.get("status-expired")).toMatchObject({ is_control: 1, reply_to_message_id: null });
    expect(byId.get("status-cancelled")).toMatchObject({ is_control: 1, reply_to_message_id: null });
    expect(byId.get("status-used")).toMatchObject({ is_control: 1, reply_to_message_id: null });
    expect(byId.get("status-sent")).toMatchObject({ is_control: 1, reply_to_message_id: null });
    expect(byId.get("z-answer-4").reply_to_message_id).toBe("a-user-4");
    expect(byId.get("a6").reply_to_message_id).toBe("u5");
    expect(db.prepare("SELECT selected_reply_id FROM messages WHERE id = 'u3'").get().selected_reply_id).toBe("a4");
    expect(db.prepare("SELECT token FROM context_consents ORDER BY token").all().map((row) => row.token)).toEqual(["used"]);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((row) => row.name)).toContain("idx_messages_user_cursor");
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((row) => row.name)).not.toContain("idx_chat_request_claims_message");
    db.close();
  });

  it("applies cleanly to empty tables", () => {
    const db = databaseAt0013();
    expect(() => db.exec(migration)).not.toThrow();
    expect(db.prepare("SELECT count(*) AS count FROM messages").get().count).toBe(0);
    db.close();
  });

  it("uses the latest ten turns and a stable target cutoff for model history", () => {
    const db = databaseAt0013();
    for (let index = 1; index <= 12; index++) {
      const userId = index === 6 ? "a-user-6" : `user-${String(index).padStart(2, "0")}`;
      const answerId = index === 6 ? "z-answer-6" : `answer-${String(index).padStart(2, "0")}`;
      const createdAt = `2026-01-01 10:${String(index).padStart(2, "0")}:00`;
      db.prepare(`INSERT INTO messages (id, owner_id, conversation_id, role, content, is_control, reply_to_message_id,
        selected_reply_id, created_at) VALUES (?, 'owner', 'c1', 'user', ?, 0, NULL, ?, ?)`)
        .run(userId, `question-${index}`, answerId, createdAt);
      db.prepare(`INSERT INTO messages (id, owner_id, conversation_id, role, content, is_control, reply_to_message_id,
        selected_reply_id, created_at) VALUES (?, 'owner', 'c1', 'assistant', ?, 0, ?, NULL, ?)`)
        .run(answerId, `answer-${index}`, userId, createdAt);
    }
    const latestQuery = buildChatHistoryQuery("c1", "owner", "user-12", false);
    const latest = db.prepare(latestQuery.sql).all(...latestQuery.bindings);
    expect(latest).toHaveLength(20);
    expect(latest[0].content).toBe("question-3");
    expect(latest.at(-1).content).toBe("answer-12");

    const regenerationQuery = buildChatHistoryQuery("c1", "owner", "a-user-6", true);
    const regeneration = db.prepare(regenerationQuery.sql).all(...regenerationQuery.bindings);
    expect(regeneration.at(-1)).toMatchObject({ role: "user", content: "question-6" });
    expect(regeneration.some((row) => row.content === "answer-6")).toBe(false);
    expect(regeneration.some((row) => row.content === "question-7")).toBe(false);
    expect(regeneration.some((row) => row.content === "answer-7")).toBe(false);
    db.close();
  });

  it("requires an existing target user for claims and allows failed attempts to be reclaimed", async () => {
    const db = databaseAt0013();
    db.prepare(`INSERT INTO messages (id, owner_id, conversation_id, role, content, created_at)
      VALUES ('u1', 'owner', 'c1', 'user', 'question', '2026-01-01 10:00:00')`).run();
    const env = {
      DB: {
        prepare(sql) {
          return {
            bind(...values) {
              return {
                async run() {
                  const result = db.prepare(sql).run(...values);
                  return { meta: { changes: result.changes } };
                }
              };
            }
          };
        }
      }
    };

    const token = await claimChatAttempt(env, "attempt-1", "request-1", "c1", "owner", "u1");
    expect(token).toBeTruthy();
    expect(await claimChatAttempt(env, "orphan-attempt", "orphan-request", "c1", "owner", "missing-user")).toBeNull();
    await updateChatAttempt(env, "attempt-1", token, "owner", "failed");
    const reclaimed = await claimChatAttempt(env, "attempt-1", "request-1", "c1", "owner", "u1");
    expect(reclaimed).toBeTruthy();
    expect(reclaimed).not.toBe(token);
    expect(db.prepare("SELECT state FROM chat_request_claims WHERE attempt_id = 'attempt-1'").get().state).toBe("processing");
    db.close();
  });
});
