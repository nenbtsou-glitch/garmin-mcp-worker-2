import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";

const TEST_ENV = {
  GARMIN_PERSONAL_API_KEY: "dummy-garmin-key",
  MCP_ACCESS_TOKEN: "super-secret-token",
  TIMEZONE: "Asia/Taipei",
};

test("rejects unauthorized requests with 401", async () => {
  const req = new Request("https://example.workers.dev/mcp", {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
  });
  const res = await worker.fetch(req, TEST_ENV);
  assert.equal(res.status, 401);
});

test("handles MCP initialize via Bearer token", async () => {
  const req = new Request("https://example.workers.dev/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${TEST_ENV.MCP_ACCESS_TOKEN}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
  });
  const res = await worker.fetch(req, TEST_ENV);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.result.serverInfo.name, "garmin-mcp-worker");
  assert.equal(data.result.protocolVersion, "2024-11-05");
});

test("handles MCP tools/list via ?token= query param", async () => {
  const req = new Request(
    `https://example.workers.dev/mcp?token=${TEST_ENV.MCP_ACCESS_TOKEN}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    }
  );
  const res = await worker.fetch(req, TEST_ENV);
  assert.equal(res.status, 200);
  const data = await res.json();
  const names = data.result.tools.map((t) => t.name);
  assert.deepEqual(names, ["get_garmin_health", "get_garmin_activities", "get_garmin_activities_by_date", "get_garmin_activity_types", "get_garmin_activity_fit", "get_garmin_readonly_catalog", "get_garmin_readonly_data", "get_garmin_accounts"]);
});

test("handles tools/call get_garmin_health with mocked Garmin API", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/personal-api-key/token")) {
      return new Response(JSON.stringify({ access_token: "mock-bearer" }), {
        status: 200,
      });
    }
    if (u.includes("/v2/dailysummaries?startDate=2026-12-13&endDate=2026-12-13")) {
      return new Response(
        JSON.stringify([
          {
            movement: { steps: { value: 8123 } },
            heartRate: { restingValue: 54 },
            stress: { avgLevel: 20 },
            calories: { burnedTotal: 2250 },
            bodyBattery: { latestValue: 75, maxValue: 96 },
          },
        ]),
        { status: 200 }
      );
    }
    if (u.includes("/dailySleep")) {
      return new Response(
        JSON.stringify({
          dailySleepDTO: {
            sleepTimeSeconds: 25200,
            sleepScores: { overall: { value: 84 } },
          },
        }),
        { status: 200 }
      );
    }
    if (u.includes("/hrv-service/hrv/2026-12-13")) {
      return new Response(
        JSON.stringify({
          hrvSummary: { lastNightAvg: 58, status: "BALANCED" },
        }),
        { status: 200 }
      );
    }
    return new Response("Not Found", { status: 404 });
  };

  try {
    const req = new Request(
      `https://example.workers.dev/mcp?token=${TEST_ENV.MCP_ACCESS_TOKEN}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "get_garmin_health",
            arguments: { date: "2026-12-13" },
          },
        }),
      }
    );
    const res = await worker.fetch(req, TEST_ENV);
    assert.equal(res.status, 200);
    const rpc = await res.json();
    const payload = JSON.parse(rpc.result.content[0].text);
    assert.equal(payload.date, "2026-12-13");
    assert.equal(payload.steps, 8123);
    assert.equal(payload.sleep_hours, 7);
    assert.equal(payload.sleep_score, 84);
    assert.equal(payload.hrv_last_night_avg, 58);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("surfaces upstream errors and supports ?debug=1 raw output", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/personal-api-key/token")) {
      return new Response(JSON.stringify({ access_token: "mock-bearer" }), { status: 200 });
    }
    if (u.includes("/dailysummaries")) {
      return new Response(JSON.stringify([{ totalSteps: 100 }]), { status: 200 });
    }
    if (u.includes("/dailySleep")) return new Response("boom", { status: 500 });
    return new Response("Not Found", { status: 404 });
  };
  try {
    const mk = (q) =>
      new Request(
        `https://example.workers.dev/health?token=${TEST_ENV.MCP_ACCESS_TOKEN}&date=2026-12-12${q}`
      );
    const plain = await (await worker.fetch(mk(""), TEST_ENV)).json();
    assert.equal(plain.steps, 100);
    assert.match(plain.errors.sleep, /HTTP 500/);
    assert.match(plain.errors.hrv, /HTTP 404/);
    assert.equal(plain.errors.daily_summary, undefined);
    assert.equal(plain.raw, undefined);

    const dbg = await (await worker.fetch(mk("&debug=1"), TEST_ENV)).json();
    assert.deepEqual(dbg.raw.daily_summary, [{ totalSteps: 100 }]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("parses sleep fields at top level (no dailySleepDTO wrapper)", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/personal-api-key/token")) {
      return new Response(JSON.stringify({ access_token: "mock-bearer" }), { status: 200 });
    }
    if (u.includes("/dailySleep")) {
      return new Response(
        JSON.stringify({ sleepTimeSeconds: 27000, sleepScores: { overall: { value: 79 } } }),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };
  try {
    const res = await worker.fetch(
      new Request(
        `https://example.workers.dev/health?token=${TEST_ENV.MCP_ACCESS_TOKEN}&date=2026-12-12`
      ),
      TEST_ENV
    );
    const data = await res.json();
    assert.equal(data.sleep_hours, 7.5);
    assert.equal(data.sleep_score, 79);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("OAuth 2.1 + PKCE end-to-end flow", async () => {
  const origin = "https://example.workers.dev";
  const redirect = "https://claude.ai/api/mcp/auth_callback";

  // 1. Unauthorized /mcp -> 401 + WWW-Authenticate
  let res = await worker.fetch(
    new Request(`${origin}/mcp`, { method: "POST", body: "{}" }),
    TEST_ENV
  );
  assert.equal(res.status, 401);
  assert.equal(
    res.headers.get("WWW-Authenticate"),
    `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`
  );

  // 2. Discovery
  for (const p of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
    const prm = await (await worker.fetch(new Request(origin + p), TEST_ENV)).json();
    assert.equal(prm.resource, `${origin}/mcp`);
    assert.deepEqual(prm.authorization_servers, [origin]);
  }
  const as = await (
    await worker.fetch(new Request(`${origin}/.well-known/oauth-authorization-server`), TEST_ENV)
  ).json();
  assert.equal(as.issuer, origin);
  assert.equal(as.authorization_endpoint, `${origin}/authorize`);
  assert.equal(as.token_endpoint, `${origin}/token`);
  assert.equal(as.registration_endpoint, `${origin}/register`);
  assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);

  // 3. Register (bad then good)
  res = await worker.fetch(
    new Request(`${origin}/register`, { method: "POST", body: JSON.stringify({ redirect_uris: ["nope"] }) }),
    TEST_ENV
  );
  assert.equal(res.status, 400);
  res = await worker.fetch(
    new Request(`${origin}/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: [redirect], client_name: "Claude" }),
    }),
    TEST_ENV
  );
  assert.equal(res.status, 201);
  const { client_id } = await res.json();
  assert.ok(client_id);

  // PKCE material
  const verifier = "a".repeat(64);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = Buffer.from(digest).toString("base64url");
  const authParams = {
    client_id,
    redirect_uri: redirect,
    state: "xyz",
    code_challenge: challenge,
    code_challenge_method: "S256",
    scope: "",
  };

  // 4. GET /authorize shows form
  res = await worker.fetch(
    new Request(`${origin}/authorize?${new URLSearchParams({ ...authParams, response_type: "code" })}`),
    TEST_ENV
  );
  assert.equal(res.status, 200);
  assert.match(await res.text(), /name="password"/);

  const postAuthorize = (password) =>
    worker.fetch(
      new Request(`${origin}/authorize`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ ...authParams, password }).toString(),
      }),
      TEST_ENV
    );

  // wrong password -> 401 form
  res = await postAuthorize("wrong");
  assert.equal(res.status, 401);

  // 5. correct password -> 302 with code + state
  res = await postAuthorize(TEST_ENV.MCP_ACCESS_TOKEN);
  assert.equal(res.status, 302);
  const loc = new URL(res.headers.get("Location"));
  assert.equal(loc.origin + loc.pathname, redirect);
  assert.equal(loc.searchParams.get("state"), "xyz");
  const code = loc.searchParams.get("code");
  assert.ok(code);

  const postToken = (fields) =>
    worker.fetch(
      new Request(`${origin}/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(fields).toString(),
      }),
      TEST_ENV
    );

  // 6. token: bad verifier rejected, good accepted
  res = await postToken({
    grant_type: "authorization_code", code, redirect_uri: redirect, client_id,
    code_verifier: "b".repeat(64),
  });
  assert.equal(res.status, 400);
  res = await postToken({
    grant_type: "authorization_code", code, redirect_uri: redirect, client_id,
    code_verifier: verifier,
  });
  assert.equal(res.status, 200);
  const tokens = await res.json();
  assert.equal(tokens.token_type, "Bearer");
  assert.equal(tokens.expires_in, 86400);
  assert.ok(tokens.access_token && tokens.refresh_token);

  // 7. Use access token on /mcp
  const callList = (bearer) =>
    worker.fetch(
      new Request(`${origin}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${bearer}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list" }),
      }),
      TEST_ENV
    );
  res = await callList(tokens.access_token);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).result.tools.length, 8);

  // refresh token must NOT work as access token
  assert.equal((await callList(tokens.refresh_token)).status, 401);

  // 8. Refresh
  res = await postToken({ grant_type: "refresh_token", refresh_token: tokens.refresh_token });
  assert.equal(res.status, 200);
  const refreshed = await res.json();
  assert.equal((await callList(refreshed.access_token)).status, 200);

  // Legacy auth still works
  res = await worker.fetch(
    new Request(`${origin}/mcp?token=${TEST_ENV.MCP_ACCESS_TOKEN}`, {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
    TEST_ENV
  );
  assert.equal(res.status, 200);
});

const callTool = async (name, args, authenticated = true, env=TEST_ENV) => {
  const res = await worker.fetch(new Request("https://example.workers.dev/mcp", {
    method: "POST", headers: authenticated ? { Authorization: `Bearer ${TEST_ENV.MCP_ACCESS_TOKEN}` } : {},
    body: JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name, arguments: args } }),
  }), env);
  return { status: res.status, rpc: await res.json() };
};
const getPayload = r => JSON.parse(r.rpc.result.content[0].text);
const exampleAct = {
  activityId: 12345678901, activityName: "Synthetic run", activityType: { typeKey: "running" },
  startTimeLocal: "2026-12-20 06:30:00", duration: 11643.21, distance: 42470.5,
  averageHR: 159, avgPower: 278, averageRunningCadenceInStepsPerMinute: 194,
};

test("history passes date and sport filters to official endpoint, preserves exact IDs and pages", async () => {
  const old = globalThis.fetch; const queries = [];
  globalThis.fetch = async (url, init) => {
    const u = new URL(url);
    if (u.pathname.includes("/personal-api-key/token")) return Response.json({access_token: "test-token"});
    assert.equal(u.origin, "https://personal.connectapi.garmin.com");
    assert.equal(u.pathname, "/activitylist-service/activities/search/activities");
    assert.equal(init.redirect, "error");
    queries.push(Object.fromEntries(u.searchParams));
    const start = Number(u.searchParams.get("start"));
    return Response.json({data: start === 0 ? [exampleAct] : start === 1 ? [{...exampleAct, activityId:"12345678902", avgPower:undefined, distance:undefined}] : []});
  };
  try {
    const a = {start_date:"2026-12-01",end_date:"2026-12-20",activity_type:"running",activity_sub_type:"trail_running",limit:20};
    const p1 = getPayload(await callTool("get_garmin_activities_by_date", a));
    assert.equal(p1.returned,1); assert.equal(p1.next_start,1); assert.equal(p1.activities[0].activity_id,"12345678901");
    assert.equal(p1.activities[0].duration_seconds,11643.21); assert.equal(p1.activities[0].avg_power,278);
    const p2 = getPayload(await callTool("get_garmin_activities_by_date", {...a,start:p1.next_start}));
    assert.equal(p2.activities[0].activity_id,"12345678902"); assert.equal(p2.activities[0].distance_meters,null); assert.equal(p2.activities[0].avg_power,null);
    const p3 = getPayload(await callTool("get_garmin_activities_by_date", {...a,start:p2.next_start}));
    assert.equal(p3.next_start,null);
    assert.deepEqual(queries[0], {start:"0",limit:"20",startDate:"2026-12-01",endDate:"2026-12-20",activityType:"running",activitySubType:"trail_running"});
    assert.deepEqual(queries.map(q=>q.start),["0","1","2"]);
  } finally { globalThis.fetch = old; }
});

test("invalid filters, invalid IDs and unauthenticated requests never reach Garmin", async () => {
  const old = globalThis.fetch; let upstream=0;
  globalThis.fetch = async () => { upstream++; throw new Error("unexpected upstream"); };
  try {
    const name="get_garmin_activities_by_date", base={start_date:"2026-12-01",end_date:"2026-12-20"};
    for (const patch of [{start_date:"2026-02-30"},{end_date:"2026-11-30"},{start:-1},{limit:0},{limit:101},{activity_type:"running&token=bad"},{activity_sub_type:"trail_running"}]) {
      const r=await callTool(name,{...base,...patch}); assert.equal(r.rpc.result.isError,true);
    }
    for (const activity_id of ["../x","0",-4,"1?x=1",9007199254740992]) assert.equal((await callTool("get_garmin_activity_fit",{activity_id})).rpc.result.isError,true);
    assert.equal((await callTool(name,base,false)).status,401);
    assert.equal((await callTool("get_garmin_activity_fit",{activity_id:"123"},false)).status,401);
    assert.equal(upstream,0);
  } finally {globalThis.fetch=old;}
});

test("legacy recent activity reader includes stable Activity ID and type metadata endpoint works", async () => {
  const old=globalThis.fetch;
  globalThis.fetch=async url=>String(url).includes("activityTypes/simple") ? Response.json([{typeKey:"running"}]) : Response.json([exampleAct]);
  try {
    const r=getPayload(await callTool("get_garmin_activities",{limit:5}));
    assert.equal(r[0].activity_id,"12345678901"); assert.equal(r[0].duration_minutes,194);
    assert.deepEqual(getPayload(await callTool("get_garmin_activity_types",{})),[{typeKey:"running"}]);
  } finally {globalThis.fetch=old;}
});

test("history schema failures and upstream HTTP errors are explicit, not empty data", async () => {
  const old=globalThis.fetch; const args={start_date:"2026-12-01",end_date:"2026-12-20"};
  try {
    globalThis.fetch=async()=>Response.json({unexpected:[]});
    let r=await callTool("get_garmin_activities_by_date",args); assert.equal(r.rpc.result.isError,true); assert.match(r.rpc.result.content[0].text,/schema/);
    globalThis.fetch=async()=>new Response("sensitive upstream error",{status:429});
    r=await callTool("get_garmin_activities_by_date",args); assert.equal(r.rpc.result.isError,true); assert.match(r.rpc.result.content[0].text,/HTTP 429/); assert.doesNotMatch(r.rpc.result.content[0].text,/sensitive/);
  } finally {globalThis.fetch=old;}
});

test("original archive is returned exclusively as a byte-exact embedded private resource", async () => {
  const old=globalThis.fetch;
  // Structurally valid synthetic ZIP, containing dummy FIT header (not an actual workout).
  const bytes=Buffer.from("UEsDBBQAAAAIAORWml3nTASBCgAAAAwAAAANAAAAc3ludGhldGljLmZpdONRYAADPTfPEABQSwECFAMUAAAACADkVppd50wEgQoAAAAMAAAADQAAAAAAAAAAAAAAgAEAAAAAc3ludGhldGljLmZpdFBLBQYAAAAAAQABADsAAAA1AAAAAAA=","base64");
  globalThis.fetch=async(url,init)=>{
    assert.equal(new URL(url).pathname,"/download-service/files/activity/12345678901");
    assert.match(init.headers.Accept,/application\/zip/);
    return new Response(bytes,{headers:{"Content-Type":"application/zip"}});
  };
  try {
    const r=await callTool("get_garmin_activity_fit",{activity_id:"12345678901"});
    assert.equal(r.rpc.result.isError,undefined);
    const resource=r.rpc.result.content[1].resource;
    assert.equal(resource.mimeType,"application/zip");
    assert.equal(resource.uri,"garmin://activity/12345678901/original.zip");
    assert.deepEqual(Buffer.from(resource.blob,"base64"),bytes);
    assert.equal(JSON.parse(r.rpc.result.content[0].text).fit_members[0].name,"synthetic.fit");
  } finally {globalThis.fetch=old;}
});

test("ZIP errors, missing file and oversize download are not reported as successful FIT", async () => {
  const old=globalThis.fetch;
  try {
    for (const make of [()=>new Response("<html>login</html>"),()=>new Response(Buffer.concat([Buffer.from([0x50,0x4b,3,4]),Buffer.alloc(25)])),()=>new Response("not found",{status:404}),()=>new Response("zip",{headers:{"Content-Length":"5000000"}}),()=>new Response(new Uint8Array(4*1024*1024+1))]) {
      globalThis.fetch=async()=>make();
      const r=await callTool("get_garmin_activity_fit",{activity_id:"12345678901"}); assert.equal(r.rpc.result.isError,true); assert.equal(r.rpc.result.content.length,1);
    }
  } finally {globalThis.fetch=old;}
});

test("catalog enumerates 23 documented datasets and preserves all returned health/activity fields", async () => {
  const old=globalThis.fetch; const calls=[];
  const original={data:[{calendarDate:"2026-12-20",complex:{zero:0,empty:null,sequence:[[1,2]],unknown_future_field:"keep"}}]};
  globalThis.fetch=async(url,init)=>{
    const u=new URL(url);
    assert.equal(u.origin,"https://personal.connectapi.garmin.com");
    assert.equal(init.method,undefined); // GET default
    calls.push(u.pathname+u.search);
    return Response.json(original);
  };
  try {
    const catalog=getPayload(await callTool("get_garmin_readonly_catalog",{}));
    assert.equal(catalog.datasets.length,23);
    assert.equal(calls.length,0);
    for(const {dataset,required} of catalog.datasets) {
      const fixtures={start_date:"2026-12-01",end_date:"2026-12-20",date:"2026-12-20",today_date:"2026-12-26",activity_id:"12345678901"};
      const args={dataset,...Object.fromEntries(required.map(k=>[k,fixtures[k]]))};
      if(dataset==="body_battery") args.chunks=2;
      if(dataset==="vo2_max") args.sport=["running","cycling"];
      const r=getPayload(await callTool("get_garmin_readonly_data",args));
      assert.equal(r.dataset,dataset);
      assert.deepEqual(r.data,original);
    }
    assert.equal(calls.length,23);
    assert.ok(calls.includes("/wellness-service/wellness/bodyBattery/reports/daily?startDate=2026-12-01&endDate=2026-12-20&chunks=2"));
    assert.ok(calls.includes("/metrics-service/metrics/maxmet/daily/2026-12-01/2026-12-20?sport=running&sport=cycling"));
    assert.ok(calls.includes("/activity-service/activity/12345678901/workouts"));
  } finally {globalThis.fetch=old;}
});
test("raw datasets reject arbitrary endpoints, invalid dates, ranges and ids; auth enforced",async()=>{
  const old=globalThis.fetch; let calls=0;
  globalThis.fetch=async()=>{calls++;throw new Error("unexpected");};
  try {
    const tool="get_garmin_readonly_data";
    for(const a of [{dataset:"__proto__"},{dataset:"../../token"},{dataset:"daily_stress",start_date:"2026-01-01",end_date:"2026-02-01"},{dataset:"body_battery",start_date:"2026-12-01",end_date:"2026-12-02",chunks:0},{dataset:"daily_heart_rate",date:"2026-02-30"},{dataset:"activity_details",activity_id:"123?secret=x"}]){
      assert.equal((await callTool(tool,a)).rpc.result.isError,true);
    }
    assert.equal((await callTool(tool,{dataset:"profile_settings"},false)).status,401);
    assert.equal(calls,0);
  } finally {globalThis.fetch=old;}
});
test("activity raw option preserves unknown fields only when explicitly requested",async()=>{
  const old=globalThis.fetch; globalThis.fetch=async()=>Response.json([{...exampleAct,unknownMetric:{test:7}}]);
  try {
    const base={start_date:"2026-12-20",end_date:"2026-12-20"};
    assert.equal(getPayload(await callTool("get_garmin_activities_by_date",base)).activities[0].raw,undefined);
    assert.deepEqual(getPayload(await callTool("get_garmin_activities_by_date",{...base,include_raw:true})).activities[0].raw.unknownMetric,{test:7});
  }finally{globalThis.fetch=old;}
});

test("get_garmin_health returns extended fields (and nulls when missing)", async () => {
  const originalFetch = globalThis.fetch;
  const mock = (full) => async (url) => {
    const u = String(url);
    if (u.includes("/personal-api-key/token")) {
      return new Response(JSON.stringify({ access_token: "mock-bearer" }), { status: 200 });
    }
    if (!full) return new Response(JSON.stringify({}), { status: 200 });
    if (u.includes("/dailysummaries")) {
      return new Response(
        JSON.stringify([
          {
            movement: { steps: { value: 9000, goal: 8000, distanceInMeters: 7200 } },
            bmrKilocalories: 1700,
            activeKilocalories: 550,
            totalKilocalories: 2250,
            bodyBatteryChargedValue: 60,
            bodyBatteryDrainedValue: 55,
            hydrationIntakeInML: 1500,
          },
        ]),
        { status: 200 }
      );
    }
    if (u.includes("/dailySleep")) {
      return new Response(
        JSON.stringify({
          sleepTimeSeconds: 28800,
          deepSleepSeconds: 5760,
          remSleepSeconds: 7200,
          lightSleepSeconds: 15840,
          awakeCount: 3,
          sleepStartTimestampLocal: Date.UTC(2026, 11, 12, 23, 30),
          sleepEndTimestampLocal: Date.UTC(2026, 11, 13, 7, 30),
        }),
        { status: 200 }
      );
    }
    if (u.includes("/hrv-service/hrv/")) {
      return new Response(
        JSON.stringify({
          hrvSummary: {
            lastNightAvg: 58,
            weeklyAvg: 55,
            status: "BALANCED",
            baseline: { lowUpper: 40, balancedLow: 46, balancedUpper: 63 },
          },
        }),
        { status: 200 }
      );
    }
    return new Response("Not Found", { status: 404 });
  };
  const call = async () => {
    const res = await worker.fetch(
      new Request(
        `https://example.workers.dev/health?token=${TEST_ENV.MCP_ACCESS_TOKEN}&date=2026-12-12`
      ),
      TEST_ENV
    );
    return res.json();
  };
  try {
    globalThis.fetch = mock(true);
    const d = await call();
    assert.equal(d.steps, 9000); // legacy fields intact
    assert.equal(d.calories_total, 2250);
    assert.equal(d.calories_resting, 1700);
    assert.equal(d.calories_active, 550);
    assert.equal(d.distance_m, 7200);
    assert.equal(d.step_goal, 8000);
    assert.equal(d.body_battery_charged, 60);
    assert.equal(d.body_battery_drained, 55);
    assert.equal(d.sleep_start, "2026-12-12T23:30");
    assert.equal(d.sleep_end, "2026-12-13T07:30");
    assert.equal(d.sleep_deep_pct, 20);
    assert.equal(d.sleep_rem_pct, 25);
    assert.equal(d.sleep_light_pct, 55);
    assert.equal(d.awake_count, 3);
    assert.equal(d.hrv_weekly_avg, 55);
    assert.deepEqual(d.hrv_baseline, { low: 46, high: 63 });
    assert.equal(d.water_ml, 1500);

    globalThis.fetch = mock(false);
    const e = await call();
    for (const k of [
      "calories_resting", "calories_active", "distance_m", "step_goal",
      "body_battery_charged", "body_battery_drained", "sleep_start", "sleep_end",
      "sleep_deep_pct", "sleep_rem_pct", "sleep_light_pct", "awake_count",
      "hrv_weekly_avg", "hrv_baseline",
    ]) {
      assert.equal(e[k], null, k);
    }
    assert.equal("water_ml" in e, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("V3 routes all account-dependent operations to the selected key and caches separately", async () => {
  const old = globalThis.fetch;
  const env={...TEST_ENV,GARMIN_PERSONAL_API_KEY:"v3-primary-key",GARMIN_PERSONAL_API_KEY_SECONDARY:"v3-secondary-key"};
  const exchanges=[]; const reads=[];
  const zip=Buffer.from("UEsDBBQAAAAIAORWml3nTASBCgAAAAwAAAANAAAAc3ludGhldGljLmZpdONRYAADPTfPEABQSwECFAMUAAAACADkVppd50wEgQoAAAAMAAAADQAAAAAAAAAAAAAAgAEAAAAAc3ludGhldGljLmZpdFBLBQYAAAAAAQABADsAAAA1AAAAAAA=","base64");
  globalThis.fetch=async(url,init)=>{
    const path=new URL(url).pathname,a=init.headers.Authorization;
    assert.equal(new URL(url).origin,"https://personal.connectapi.garmin.com");assert.equal(init.redirect,"error");
    if(path.includes("/personal-api-key/token")){exchanges.push(a);if(a==="ApiKey v3-primary-key")return Response.json({access_token:"bearer-primary"});if(a==="ApiKey v3-secondary-key")return Response.json({access_token:"bearer-secondary"});throw Error("unexpected key");}
    assert.match(a,/^Bearer bearer-(primary|secondary)$/);const secondary=a.endsWith("secondary");reads.push([path,secondary]);
    if(path.includes("/download-service/"))return new Response(zip,{headers:{"Content-Type":"application/zip"}});
    if(path.includes("activityTypes"))return Response.json([{key:secondary?"walking":"running"}]);
    if(path.includes("activities/search"))return Response.json([{...exampleAct,activityId:secondary?11111111112:11111111111}]);
    if(path.includes("dailysummaries"))return Response.json([{totalSteps:secondary?222:111}]);
    if(path.includes("/dailySleep"))return Response.json({dailySleepDTO:{sleepTimeSeconds:secondary?20000:10000}});
    if(path.includes("/hrv-service/"))return Response.json({hrvSummary:{lastNightAvg:secondary?22:11}});
    return Response.json({which:secondary?"secondary":"primary"});
  };
  try {
    const accounts=getPayload(await callTool("get_garmin_accounts",{},true,env));assert.equal(accounts.default_account,"ultranenb");assert.deepEqual(accounts.accounts,[{account:"ultranenb",configured:true},{account:"secondary",configured:true}]);assert.equal(exchanges.length,0);
    const [a,b]=await Promise.all([callTool("get_garmin_health",{date:"2026-12-20"},true,env),callTool("get_garmin_health",{date:"2026-12-20",account:"secondary"},true,env)]);
    assert.equal(getPayload(a).account,"ultranenb");assert.equal(getPayload(a).steps,111);assert.equal(getPayload(b).account,"secondary");assert.equal(getPayload(b).steps,222);assert.equal(getPayload(b).hrv_last_night_avg,22);
    assert.deepEqual(exchanges.sort(),["ApiKey v3-primary-key","ApiKey v3-secondary-key"]);
    for(const account of ["ultranenb","secondary"]){
      const expected=account==="secondary"?"11111111112":"11111111111";
      let a=getPayload(await callTool("get_garmin_activities",{account},true,env));assert.equal(a[0].activity_id,expected);assert.equal(a[0].account,account);
      let h=getPayload(await callTool("get_garmin_activities_by_date",{account,start_date:"2026-12-20",end_date:"2026-12-20"},true,env));assert.equal(h.activities[0].activity_id,expected);assert.equal(h.account,account);
      let t=getPayload(await callTool("get_garmin_activity_types",{account},true,env));assert.equal(t[0].key,account==="secondary"?"walking":"running");
      let d=getPayload(await callTool("get_garmin_readonly_data",{dataset:"profile_settings",account},true,env));assert.equal(d.account,account);assert.equal(d.data.which,account==="secondary"?"secondary":"primary");
      let f=await callTool("get_garmin_activity_fit",{activity_id:expected,account},true,env);assert.equal(getPayload(f).account,account);assert.equal(f.rpc.result.content[1].resource.uri,account==="secondary"?`garmin://account/secondary/activity/${expected}/original.zip`:`garmin://activity/${expected}/original.zip`);
    }
    assert.equal(exchanges.length,2);assert.ok(reads.some(x=>x[1])&&reads.some(x=>!x[1]));
    let rest=await worker.fetch(new Request("https://example.workers.dev/health?date=2026-12-20&account=secondary",{headers:{Authorization:`Bearer ${env.MCP_ACCESS_TOKEN}`}}),env);assert.equal((await rest.json()).account,"secondary");
  } finally {globalThis.fetch=old;}
});

test("V3 rejects invalid/missing/identical second keys without touching the original account",async()=>{
 const old=globalThis.fetch;let calls=0;globalThis.fetch=async()=>{calls++;throw Error("unexpected upstream")};
 try{
   for(const args of [{account:"wrong"},{account:null},{account:""},{account:"secondary"}]){let r=await callTool("get_garmin_activities",args,true,TEST_ENV);assert.equal(r.rpc.result.isError,true);}
   const identical={...TEST_ENV,GARMIN_PERSONAL_API_KEY_SECONDARY:TEST_ENV.GARMIN_PERSONAL_API_KEY};
   assert.equal((await callTool("get_garmin_health",{account:"secondary"},true,identical)).rpc.result.isError,true);
   assert.equal((await callTool("get_garmin_activities",{account:"secondary"},false,identical)).status,401);
   assert.equal(calls,0);
 }finally{globalThis.fetch=old;}
});

test("V3 secondary key rotation and per-account 401 refresh never reuse another account's bearer",async()=>{
 const old=globalThis.fetch;let tokens=[],calls=[], secondaryN=0, primaryN=0, rejectSecondary=false;
 const env={...TEST_ENV,GARMIN_PERSONAL_API_KEY:"rot-primary",GARMIN_PERSONAL_API_KEY_SECONDARY:"rot-secondary-a"};
 globalThis.fetch=async(url,init)=>{
  const a=init.headers.Authorization;if(String(url).includes("/personal-api-key/token")){
    tokens.push(a);if(a==="ApiKey rot-primary")return Response.json({access_token:`p-${++primaryN}`});
    if(a==="ApiKey rot-secondary-a")return Response.json({access_token:`a-${++secondaryN}`});
    if(a==="ApiKey rot-secondary-b")return Response.json({access_token:`b-${++secondaryN}`});
    if(a==="ApiKey bad-secondary")return new Response("secret key rejected",{status:401});
    throw Error("unexpected key");}
  calls.push(a);if(rejectSecondary&&a==="Bearer a-1"){rejectSecondary=false;return new Response("denied",{status:401});}return Response.json({tokenType:a.slice(7,8)});
 };
 try{
  const read=async(account,e=env)=>getPayload(await callTool("get_garmin_readonly_data",{account,dataset:"profile_settings"},true,e));
  assert.equal((await read("ultranenb")).data.tokenType,"p");assert.equal((await read("secondary")).data.tokenType,"a");
  rejectSecondary=true;assert.equal((await read("secondary")).data.tokenType,"a");assert.equal(secondaryN,2);assert.equal(primaryN,1);
  const rotated={...env,GARMIN_PERSONAL_API_KEY_SECONDARY:"rot-secondary-b"};assert.equal((await read("secondary",rotated)).data.tokenType,"b");assert.equal((await read("ultranenb",rotated)).data.tokenType,"p");
  const bad={...env,GARMIN_PERSONAL_API_KEY_SECONDARY:"bad-secondary"};const r=await callTool("get_garmin_readonly_data",{account:"secondary",dataset:"profile_settings"},true,bad);assert.equal(r.rpc.result.isError,true);assert.match(r.rpc.result.content[0].text,/secondary.*401/);assert.doesNotMatch(r.rpc.result.content[0].text,/bad-secondary|secret key/);
  assert.equal((await read("ultranenb",bad)).data.tokenType,"p");assert.equal(primaryN,1);assert.deepEqual(tokens,["ApiKey rot-primary","ApiKey rot-secondary-a","ApiKey rot-secondary-a","ApiKey rot-secondary-b","ApiKey bad-secondary"]);
 }finally{globalThis.fetch=old;}
});
