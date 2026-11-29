import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { ProoflineClient, ProoflineError } from "../dist/index.js";

const orgId = "00000000-0000-7000-8000-000000000001";
const reviewId = "00000000-0000-7000-8000-000000000002";
const assessmentId = "00000000-0000-7000-8000-000000000003";
const token = "plp_customer_canary_3331";
const sleepDelays = new Set([
  1_000, 2_000, 4_000, 5_000, 8_000, 10_000, 16_000, 32_000,
]);
const reviewBase = {
  id: reviewId,
  kind: "PULL_REQUEST",
  assessment_count: 1,
  environment_display_names: ["production"],
  finding_count: 0,
  trigger_origin: "MANUAL",
  publication: "WITHHELD",
  created_at: "2026-09-30T12:00:00Z",
  stoppable: false,
  related_reviews: [],
  subjects: [],
  actions: {
    promote_findings: false,
    rerun: false,
    publish: false,
    stop: false,
    validate_findings: false,
  },
};
const assessmentBase = {
  id: assessmentId,
  environment_display_name: "production",
  domains: [],
  findings: [],
  release_evidence_gap: null,
  checks: { receipt_recorded: true, status: "READY", families: [] },
};
const review = (status = "RUNNING", publicKey = "review-3331") => ({
  ...reviewBase,
  public_key: publicKey,
  status,
  assessments: [{ ...assessmentBase, status }],
});

function fail(response, spec) {
  if (spec === "hang") return;
  if (spec === "reset") {
    response.destroy();
    return;
  }
  const status = typeof spec === "number" ? spec : spec.status;
  const title = typeof spec === "number" ? `err-${status}` : spec.title;
  response.writeHead(status, {
    "Content-Type": "application/problem+json",
    Connection: "close",
  });
  response.end(JSON.stringify({ title, status }));
}

async function harness(t) {
  let now = 10_000;
  let sleeps = [];
  let requests = 0;
  let handler;
  t.mock.method(performance, "now", () => now);
  const original = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, delay, ...rest) => {
    if (!sleepDelays.has(delay)) return original(callback, delay, ...rest);
    sleeps.push(delay);
    now += delay;
    return original(callback, 0, ...rest);
  });
  const http = createServer((_, response) => {
    requests += 1;
    const body = handler(requests, response);
    if (!body) return;
    response.writeHead(200, {
      "Content-Type": "application/json",
      Connection: "close",
    });
    response.end(JSON.stringify(body));
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  t.after(
    () =>
      new Promise((resolve) => {
        http.close(resolve);
        http.closeAllConnections();
      }),
  );
  const baseUrl = `http://127.0.0.1:${http.address().port}`;
  const client = new ProoflineClient({ baseUrl, token });
  return {
    reviewUrl: `${baseUrl}/orgs/by-id/${orgId}/reviews/${reviewId}`,
    advance: (ms) => {
      now += ms;
    },
    requests: () => requests,
    sleeps: () => sleeps,
    wait(nextHandler, options) {
      requests = 0;
      sleeps = [];
      handler = nextHandler;
      return client.waitForReview(orgId, reviewId, options);
    },
  };
}

test("waitForReview recovers from reset, 502, or 504 after poll 1 without changing interval", async (t) => {
  const h = await harness(t);
  for (const mode of ["reset", 502, 504]) {
    const out = await h.wait((n, res) => {
      if (n === 1) return review("RUNNING", "p1");
      if (n === 2) return fail(res, mode);
      return review(n === 3 ? "RUNNING" : "COMPLETED", `p${n}`);
    });
    assert.equal(out.status, "COMPLETED");
    assert.equal(out.review.public_key, "p4");
    assert.deepEqual(h.sleeps(), [5_000, 1_000, 10_000]);
  }
});

const transientCycle = ["reset", 502, 504];
const transientBurst = (r, idx) => fail(r, transientCycle[idx % 3]);
const retrySleeps = [1_000, 2_000, 4_000, 8_000, 16_000, 32_000];

test("waitForReview tolerates 6 consecutive transient failures with 1s, 2s, 4s, 8s, 16s, 32s delays", async (t) => {
  const h = await harness(t);
  const out = await h.wait((n, res) =>
    n === 1
      ? review("RUNNING")
      : n <= 7
        ? transientBurst(res, n - 2)
        : review("COMPLETED", "recovered-6"),
  );
  assert.equal(out.status, "COMPLETED");
  assert.equal(out.review.public_key, "recovered-6");
  assert.deepEqual(h.sleeps(), [5_000, ...retrySleeps]);
});

test("waitForReview gives up after 6 consecutive failures and rethrows the last error", async (t) => {
  const h = await harness(t);
  await assert.rejects(
    h.wait((n, res) =>
      n === 1
        ? review("RUNNING")
        : n <= 7
          ? transientBurst(res, n - 2)
          : fail(res, { status: 502, title: "seventh-502" }),
    ),
    (err) =>
      err instanceof ProoflineError &&
      err.status === 502 &&
      err.title === "seventh-502",
  );
  assert.equal(h.requests(), 8);
  assert.deepEqual(h.sleeps(), [5_000, ...retrySleeps]);
});

test("waitForReview resets consecutive failure count after a successful poll", async (t) => {
  const h = await harness(t);
  const out = await h.wait((n, res) => {
    if (n === 1 || n === 8) return review("RUNNING");
    if (n <= 14) return transientBurst(res, n - 2);
    return review("COMPLETED", "reset-ok");
  });
  assert.equal(out.status, "COMPLETED");
  assert.deepEqual(h.sleeps(), [5_000, ...retrySleeps, 10_000, ...retrySleeps]);
});

test("waitForReview still rethrows transient errors on poll 1", async (t) => {
  const h = await harness(t);
  for (const mode of ["reset", 502, 504]) {
    await assert.rejects(
      h.wait((_, res) => fail(res, mode)),
      (err) =>
        err instanceof ProoflineError &&
        (mode === "reset"
          ? err.status === 0 && err.type === "urn:proofline:sdk:transport"
          : err.status === mode),
    );
    assert.equal(h.requests(), 1);
    assert.deepEqual(h.sleeps(), []);
  }
});

test("waitForReview does not tolerate non-transient statuses after poll 1", async (t) => {
  const h = await harness(t);
  for (const status of [401, 403, 404, 500]) {
    await assert.rejects(
      h.wait((n, res) => (n === 1 ? review("RUNNING") : fail(res, status))),
      (err) => err instanceof ProoflineError && err.status === status,
    );
    assert.equal(h.requests(), 2);
    assert.deepEqual(h.sleeps(), [5_000]);
  }
});

test("waitForReview returns TIMED_OUT with retained review when backoff reaches deadline", async (t) => {
  const h = await harness(t);
  const out = await h.wait(
    (n, res) => (n === 1 ? review("RUNNING", "retained") : fail(res, 502)),
    { timeoutMs: 6_000 },
  );
  assert.equal(out.status, "TIMED_OUT");
  assert.equal(out.reason, "the review did not finish before timeoutMs");
  assert.equal(out.reviewUrl, h.reviewUrl);
  assert.equal(out.review.public_key, "retained");
  assert.deepEqual(h.sleeps(), [5_000]);
});

test("waitForReview preserves post-deadline errors and timeout handling", async (t) => {
  const h = await harness(t);
  for (const status of [502, 504]) {
    await assert.rejects(
      h.wait(
        (n, res) => {
          if (n === 1) return review("RUNNING", "retained");
          h.advance(200);
          return fail(res, status);
        },
        { timeoutMs: 5_100 },
      ),
      (err) => err instanceof ProoflineError && err.status === status,
    );
  }
  for (const [mode, timeoutMs] of [
    ["reset", 5_100],
    ["hang", 5_040],
  ]) {
    const out = await h.wait(
      (n, res) => {
        if (n === 1) return review("RUNNING", "retained");
        if (mode !== "hang") h.advance(200);
        return fail(res, mode);
      },
      { timeoutMs },
    );
    assert.equal(out.status, "TIMED_OUT");
    assert.equal(out.review.public_key, "retained");
    assert.deepEqual(h.sleeps(), [5_000]);
  }
});
