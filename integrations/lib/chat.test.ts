import { assert, test } from "../../runtime/testing.ts";
import { personName } from "./chat.ts";

test("personName: a name as it comes, or a chat user's first name, username or name", () => {
  assert.equal(personName("Ana"), "Ana");
  assert.equal(personName({ first_name: "Luis", username: "luisito" }), "Luis");
  assert.equal(personName({ username: "luisito" }), "luisito");
  assert.equal(personName({ name: "Eduard" }), "Eduard");
  assert.equal(personName({ id: 7 }, "Alguien"), "Alguien");
  assert.equal(personName(null, "Alguien"), "Alguien");
  assert.equal(personName("", "Alguien"), "Alguien");
});
