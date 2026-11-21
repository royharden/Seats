/** Local HTTP provider configuration edges. No network and no Twilio. */
import assert from "node:assert/strict";
import test from "node:test";
import { createLocalHttpProvider, type LocalHttpProviderOptions } from "../src/local-http-provider.ts";

const refused = "Local synthetic provider configuration unavailable";
const key = new Uint8Array(32);
const valid: LocalHttpProviderOptions = {
  environment: "local",
  sinkUrl: "http://127.0.0.1:20200/",
  timeoutMs: 1000,
  witnessKeyId: "lane-a",
  witnessKey: key,
};

test("item 1 a local loopback configuration creates a provider", () => {
  // what_bug_this_catches: the named local sink options failing closed.
  const provider = createLocalHttpProvider(valid);
  assert.equal(typeof provider.openSubmitWindow, "function");
});

test("item 2 production, https, localhost, and port 5501 are refused", () => {
  // what_bug_this_catches: a production flag, https, localhost, or port 5501 opening the local adapter.
  assert.throws(
    () => createLocalHttpProvider({ ...valid, environment: "production" as "local" }),
    { name: "Error", message: refused },
  );
  assert.throws(
    () => createLocalHttpProvider({ ...valid, sinkUrl: "https://127.0.0.1:20200/" }),
    { name: "Error", message: refused },
  );
  assert.throws(
    () => createLocalHttpProvider({ ...valid, sinkUrl: "http://localhost:20200/" }),
    { name: "Error", message: refused },
  );
  assert.throws(
    () => createLocalHttpProvider({ ...valid, sinkUrl: "http://127.0.0.1:5501/" }),
    { name: "Error", message: refused },
  );
});

test("item 3 out-of-band ports, another pathname, and the timeout bounds are refused", () => {
  // what_bug_this_catches: a port outside 20000..29999, a non-root path, or a timeout outside 1..30000 being accepted.
  assert.throws(
    () => createLocalHttpProvider({ ...valid, sinkUrl: "http://127.0.0.1:19999/" }),
    { name: "Error", message: refused },
  );
  assert.throws(
    () => createLocalHttpProvider({ ...valid, sinkUrl: "http://127.0.0.1:30000/" }),
    { name: "Error", message: refused },
  );
  assert.throws(
    () => createLocalHttpProvider({ ...valid, sinkUrl: "http://127.0.0.1:20200/messages" }),
    { name: "Error", message: refused },
  );
  assert.throws(
    () => createLocalHttpProvider({ ...valid, timeoutMs: 0 }),
    { name: "Error", message: refused },
  );
  assert.throws(
    () => createLocalHttpProvider({ ...valid, timeoutMs: 30001 }),
    { name: "Error", message: refused },
  );
  const allowed = createLocalHttpProvider({ ...valid, sinkUrl: "http://127.0.0.1:20178/" });
  assert.equal(typeof allowed.openSubmitWindow, "function");
});

test("item 4 a short witness key and an empty witness key id are refused", () => {
  // what_bug_this_catches: a 31-byte witness key or a blank key id still configuring the adapter.
  assert.throws(
    () => createLocalHttpProvider({ ...valid, witnessKey: new Uint8Array(31) }),
    { name: "Error", message: refused },
  );
  assert.throws(
    () => createLocalHttpProvider({ ...valid, witnessKeyId: "" }),
    { name: "Error", message: refused },
  );
});
