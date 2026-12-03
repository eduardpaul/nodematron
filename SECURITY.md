# Security

Report a vulnerability privately through GitHub's **Security → Report a vulnerability** on this
repository, not in a public issue. Say what is affected (runtime, studio, `ctl`, an integration, the
image) and how to reproduce it.

Worth knowing before you report:

- The runtime trusts its MQTT broker: whoever can publish can call commands, and whoever can
  subscribe reads state, store and settings. Don't expose the broker without users and ACLs.
- The studio writes and runs code. On any address but loopback it refuses to serve without
  `STUDIO_TOKEN` (the container makes one if none is given).
- Secrets go through `ctx.secret()`, never in settings, state or logs.
