import { defineService } from "../runtime/host.ts";
import { assert, harness, test } from "../runtime/testing.ts";
import home from "./home.ts";

test("home keeps the house's facts: people and the owner, quiet hours, shared addresses, who is at home", async () => {
  const t = await harness();
  await t.start(home);
  await t.call("home", "person", { id: "ana", name: "Ana", chat: 42 });
  await t.call("home", "person", { id: "luis", name: "Luis" });
  await t.call("home", "set", {
    owner: "ana",
    quiet: { from: "23:00", to: "7:30" },
    urls: { media: "http://media.local:8096/" },
  });
  const s = t.state("home");
  assert.equal(s.owner, "ana");
  assert.deepEqual(s.quiet, { from: "23:00", to: "07:30" });
  assert.equal(s.urls.media, "http://media.local:8096");
  await assert.rejects(t.call("home", "set", { owner: "nobody" }), /no person nobody/);
  await t.call("home", "presence", { who: "ana", home: true });
  await t.call("home", "presence", { who: "ana", home: true });
  assert.deepEqual(t.state("home").present, ["ana"]);
  assert.deepEqual(t.events("home", "arrived"), [{ who: "ana" }]);
  assert.equal(t.retained("home/home/$summary"), "Home: Ana at home");
  await t.call("home", "presence", { who: "ana", home: false });
  assert.deepEqual(t.events("home", "left"), [{ who: "ana" }]);
  await t.call("home", "person", { id: "ana", remove: true });
  assert.equal(t.state("home").owner, null);
});

test("a service's setting follows a fact of home (fromHome) until it is set in the service", async () => {
  const t = await harness();
  await t.start(
    home,
    defineService({
      id: "player",
      settings: { media: { type: "string", format: "url", fromHome: "urls.media", doc: "" } },
      commands: { where: { doc: "", run: (ctx) => ctx.settings.media } },
    }),
  );
  assert.equal(await t.call("player", "where"), null);
  await t.call("home", "set", { urls: { media: "http://media.local:8096" } });
  await t.until(async () => (await t.call("player", "where")) === "http://media.local:8096", "5s");
});
