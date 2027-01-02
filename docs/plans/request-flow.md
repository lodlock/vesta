# The way of a request

**Goal (owner):** every step can be set by the user.

1. **A router or fixed rules** look at the request. The user chooses: router, rules, both or neither.
2. **The model is chosen by purpose**: [model-by-purpose.md](model-by-purpose.md).
3. **The model answers** and calls a tool if it needs one.
4. **The user's list of tools**: built in, modules, servers of the MCP kind, online services, other apps. One list, one page:
   [model-tools.md](model-tools.md).
5. The result goes back to the model, then the answer comes.

**Today:** step 1 exists in part (a router and fixed actions). Step 2 is missing: there is a default model and a model per chat. Step 4 has
built-in tools only, as a fixed list. LODNARB has an MCP server, so others can read from it; using other servers as tools is new.

## Rules
- If a rule can answer a step, no model is loaded.
- A model set by hand for a chat wins over every automatic choice.
- Tools per purpose: a model for code need not carry the phone's tools. That saves context.
- Everything starts offline. Online as the default happens only if the user switches it on; that holds for models, servers,
  services and tools. LODNARB never goes online by itself because something offline failed. It offers it.
- What leaves the phone is off by default, marked as online and allowed one by one.
- The rules about authority stay: a model's output never permits an action by itself (`lib/guards/`, `docs/router-backends.md`).
