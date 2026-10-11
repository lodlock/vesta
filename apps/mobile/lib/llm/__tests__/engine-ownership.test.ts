// Who owns the engine: acquisition, release, cancellation authority and the
// diagnostics rows that report them.
//
// The module under test is a pure leaf — a counter, a slot and the functions
// that read them — so nothing here is mocked. What the cases are about is the
// set of rules `docs/BUGS.md` #42, #43 and #49 came from:
//
//   one owner at a time; turn ids are never reused; a claim is the only
//   authority; a stale claim is ignored rather than applied to whoever is
//   running now; and background work is the one owner a user turn may take
//   the engine from.

import {
  acquireEngine,
  cancellableOwner,
  claimIsLive,
  currentEngineOwner,
  describeSurface,
  engineOwnerDiagnostics,
  releaseEngine,
  transitionEngineOwner,
  __resetEngineOwnerForTests,
  type EngineClaim,
} from "../engine-owner";

function claim(acquisition: ReturnType<typeof acquireEngine>): EngineClaim {
  if (!acquisition.acquired) throw new Error("expected the acquisition to succeed");
  return acquisition.claim;
}

beforeEach(() => {
  __resetEngineOwnerForTests();
});

describe("one owner at a time", () => {
  it("a chat turn takes the engine and gives it back", () => {
    expect(currentEngineOwner()).toBeNull();

    const chat = claim(acquireEngine({ surface: "chat", conversationId: "c1" }));
    const owner = currentEngineOwner();
    expect(owner?.surface).toBe("chat");
    expect(owner?.conversationId).toBe("c1");
    expect(owner?.state).toBe("generating");
    expect(claimIsLive(chat)).toBe(true);

    expect(releaseEngine(chat)).toBe(true);
    expect(currentEngineOwner()).toBeNull();
    expect(claimIsLive(chat)).toBe(false);
  });

  it("an assist turn takes it the same way, and is a DIFFERENT owner", () => {
    const chat = claim(acquireEngine({ surface: "chat", conversationId: "c1" }));
    releaseEngine(chat);

    const assist = claim(acquireEngine({ surface: "assist" }));
    expect(assist.turnId).not.toBe(chat.turnId);
    // The fact that made ownership necessary: an assist turn has no
    // conversation of its own, so a conversation id cannot tell the two apart.
    expect(assist.conversationId).toBeNull();
    expect(currentEngineOwner()?.surface).toBe("assist");
  });

  it("two assist turns are two owners, although neither has a conversation", () => {
    const first = claim(acquireEngine({ surface: "assist" }));
    releaseEngine(first);
    const second = claim(acquireEngine({ surface: "assist" }));

    expect(second.turnId).not.toBe(first.turnId);
    expect(first.conversationId).toBeNull();
    expect(second.conversationId).toBeNull();
    // And the first is not live any more, so nothing it still holds can act.
    expect(claimIsLive(first)).toBe(false);
    expect(claimIsLive(second)).toBe(true);
  });

  it("background is not assist, although neither is chat", () => {
    const background = claim(acquireEngine({ surface: "background" }));
    expect(background.surface).toBe("background");
    expect(describeSurface("background")).not.toBe(describeSurface("assist"));
    // Which is the whole point: `conversationId: null` was all a background
    // pass ever declared about itself, and the assist surface declares it too.
    expect(background.conversationId).toBeNull();
  });

  it("chat and assist cannot own the engine at the same time", () => {
    const chat = claim(acquireEngine({ surface: "chat", conversationId: "c1" }));

    const refused = acquireEngine({ surface: "assist" });
    expect(refused.acquired).toBe(false);
    if (refused.acquired) throw new Error("unreachable");
    expect(refused.heldBy.turnId).toBe(chat.turnId);
    expect(refused.reason).toContain("chat turn");
    // And the holder is untouched by the refusal.
    expect(currentEngineOwner()?.turnId).toBe(chat.turnId);
  });

  it("refuses a second chat turn too, and names the one that has it", () => {
    claim(acquireEngine({ surface: "chat", conversationId: "c1" }));
    const second = acquireEngine({ surface: "chat", conversationId: "c1" });
    expect(second.acquired).toBe(false);
  });

  it("says a confirmation is being waited on when it refuses during one", () => {
    const chat = claim(acquireEngine({ surface: "chat", conversationId: "c1" }));
    transitionEngineOwner(chat, "awaiting-consent");
    const refused = acquireEngine({ surface: "assist" });
    if (refused.acquired) throw new Error("unreachable");
    expect(refused.reason).toContain("waiting for a confirmation");
  });
});

describe("the one pre-emption", () => {
  it("a chat turn takes the engine from a background extraction", () => {
    const background = claim(acquireEngine({ surface: "background" }));
    const chat = acquireEngine({ surface: "chat", conversationId: "c1" });

    expect(chat.acquired).toBe(true);
    expect(currentEngineOwner()?.surface).toBe("chat");
    // Revoked, not released: the background pass's own continuations can now
    // see that they no longer own anything.
    expect(claimIsLive(background)).toBe(false);
  });

  it("an assist turn may pre-empt background as well", () => {
    claim(acquireEngine({ surface: "background" }));
    expect(acquireEngine({ surface: "assist" }).acquired).toBe(true);
  });

  it("the pre-empted pass's release does NOT clear the new owner", () => {
    const background = claim(acquireEngine({ surface: "background" }));
    const chat = claim(acquireEngine({ surface: "chat", conversationId: "c1" }));

    expect(releaseEngine(background)).toBe(false);
    expect(currentEngineOwner()?.turnId).toBe(chat.turnId);
  });

  it("background never takes the engine from a turn", () => {
    claim(acquireEngine({ surface: "chat", conversationId: "c1" }));
    expect(acquireEngine({ surface: "background" }).acquired).toBe(false);

    __resetEngineOwnerForTests();
    claim(acquireEngine({ surface: "assist" }));
    expect(acquireEngine({ surface: "background" }).acquired).toBe(false);
  });

  it("no two foreground surfaces pre-empt each other", () => {
    const chat = claim(acquireEngine({ surface: "chat", conversationId: "c1" }));
    expect(acquireEngine({ surface: "assist" }).acquired).toBe(false);
    expect(currentEngineOwner()?.turnId).toBe(chat.turnId);
  });

  it("a system operation is not pre-emptible either", () => {
    claim(acquireEngine({ surface: "system" }));
    expect(acquireEngine({ surface: "chat", conversationId: "c1" }).acquired).toBe(false);
  });
});

describe("cancellation authority", () => {
  it("a surface's Stop reaches only that surface's work", () => {
    const chat = claim(acquireEngine({ surface: "chat", conversationId: "c1" }));

    expect(cancellableOwner({ surface: "chat" })?.turnId).toBe(chat.turnId);
    // #43: assist's Back used to call the process-global stop and cancel this.
    expect(cancellableOwner({ surface: "assist" })).toBeNull();
    expect(cancellableOwner({ surface: "background" })).toBeNull();
  });

  it("an assist Back does not reach a chat turn and vice versa", () => {
    claim(acquireEngine({ surface: "assist" }));
    expect(cancellableOwner({ surface: "assist" })).not.toBeNull();
    expect(cancellableOwner({ surface: "chat", conversationId: "c1" })).toBeNull();
  });

  it("a background timeout does not reach a foreground turn", () => {
    // The concrete sequence: a conversation switch starts a drain, the drain's
    // generate queues behind the user's turn, and its 30 s timer fires while
    // the user's answer is still decoding.
    const background = claim(acquireEngine({ surface: "background" }));
    const chat = claim(acquireEngine({ surface: "chat", conversationId: "c1" }));

    expect(cancellableOwner({ claim: background })).toBeNull();
    expect(cancellableOwner({ claim: chat })?.turnId).toBe(chat.turnId);
  });

  it("a stale claim cannot cancel the turn that replaced it", () => {
    const first = claim(acquireEngine({ surface: "assist" }));
    releaseEngine(first);
    const second = claim(acquireEngine({ surface: "assist" }));

    expect(cancellableOwner({ claim: first })).toBeNull();
    expect(cancellableOwner({ claim: second })?.turnId).toBe(second.turnId);
  });

  it("a Stop arriving after the answer landed cancels nothing", () => {
    const chat = claim(acquireEngine({ surface: "chat", conversationId: "c1" }));
    releaseEngine(chat);
    expect(cancellableOwner({ surface: "chat", conversationId: "c1" })).toBeNull();
    expect(cancellableOwner({ claim: chat })).toBeNull();
  });

  it("a chat Stop still reaches a turn whose conversation the user has left", () => {
    // Deliberate: the orphaned turn is still the user's own, and there is
    // nothing else a Stop in chat could have meant. Only another SURFACE's
    // work is protected from it.
    claim(acquireEngine({ surface: "chat", conversationId: "c1" }));
    expect(cancellableOwner({ surface: "chat", conversationId: "c2" })).toBeNull();
    expect(cancellableOwner({ surface: "chat" })).not.toBeNull();
  });
});

describe("transitions", () => {
  it("records the state and when it changed", () => {
    const chat = claim(acquireEngine({ surface: "chat", conversationId: "c1", now: 1000 }));
    expect(currentEngineOwner()?.lastTransitionAt).toBe(1000);

    expect(transitionEngineOwner(chat, "awaiting-consent", 5000)).toBe(true);
    expect(currentEngineOwner()?.state).toBe("awaiting-consent");
    expect(currentEngineOwner()?.lastTransitionAt).toBe(5000);
    // Still the same turn, and still the same acquisition time.
    expect(currentEngineOwner()?.turnId).toBe(chat.turnId);
    expect(currentEngineOwner()?.acquiredAt).toBe(1000);
  });

  it("a stale transition is dropped, not applied to the live owner", () => {
    const first = claim(acquireEngine({ surface: "chat", conversationId: "c1" }));
    releaseEngine(first);
    const second = claim(acquireEngine({ surface: "assist" }));

    expect(transitionEngineOwner(first, "resetting")).toBe(false);
    expect(currentEngineOwner()?.state).toBe("generating");
    expect(currentEngineOwner()?.turnId).toBe(second.turnId);
  });

  it("re-asserting the current state is a no-op rather than a transition", () => {
    const chat = claim(acquireEngine({ surface: "chat", conversationId: "c1", now: 1000 }));
    expect(transitionEngineOwner(chat, "generating", 9000)).toBe(true);
    expect(currentEngineOwner()?.lastTransitionAt).toBe(1000);
  });

  it("a transition with no owner at all is dropped", () => {
    const chat = claim(acquireEngine({ surface: "chat", conversationId: "c1" }));
    releaseEngine(chat);
    expect(transitionEngineOwner(chat, "cleaning-up")).toBe(false);
  });
});

describe("turn ids", () => {
  it("are never reused, so a stale claim can never match a later turn", () => {
    const ids = new Set<string>();
    for (let i = 0; i < 20; i++) {
      const c = claim(acquireEngine({ surface: i % 2 === 0 ? "chat" : "assist", now: 1000 }));
      ids.add(c.turnId);
      releaseEngine(c);
    }
    expect(ids.size).toBe(20);
  });

  it("name their surface, so a record cannot be read as another surface's", () => {
    const assist = claim(acquireEngine({ surface: "assist" }));
    expect(assist.turnId.startsWith("assist-")).toBe(true);
    releaseEngine(assist);
    const background = claim(acquireEngine({ surface: "background" }));
    expect(background.turnId.startsWith("background-")).toBe(true);
  });

  it("survive the test reset, which clears the owner and not the counter", () => {
    const first = claim(acquireEngine({ surface: "chat" }));
    __resetEngineOwnerForTests();
    const second = claim(acquireEngine({ surface: "chat" }));
    expect(second.turnId).not.toBe(first.turnId);
  });
});

describe("what diagnostics may read", () => {
  it("says so plainly when nothing owns the engine", () => {
    const rows = engineOwnerDiagnostics();
    expect(rows.engineOwner).toContain("none");
    expect(rows.engineOwner).toContain("process-local");
    // And nothing else is invented for an engine nobody holds.
    expect(Object.keys(rows)).toEqual(["engineOwner"]);
  });

  it("reports the owner, its turn, its state and how long it has held it", () => {
    const chat = claim(acquireEngine({ surface: "chat", conversationId: "c1", now: 1_000 }));
    transitionEngineOwner(chat, "awaiting-consent", 3_000);
    const rows = engineOwnerDiagnostics(5_000);

    expect(rows.engineOwner).toBe("chat (process-local)");
    expect(rows.engineOwnerTurn).toBe(chat.turnId);
    expect(rows.engineOwnerConversation).toBe("c1");
    expect(rows.engineOwnerState).toBe("awaiting-consent");
    expect(rows.engineOwnerHeldFor).toBe("4.0s");
    expect(rows.engineOwnerLastTransition).toBe("2.0s ago");
  });

  it("does not report an absent conversation as a conversation", () => {
    claim(acquireEngine({ surface: "assist", now: 1_000 }));
    const rows = engineOwnerDiagnostics(1_000);
    expect(rows.engineOwnerConversation).toContain("owns no conversation");
    expect(rows.engineOwnerLastTransition).toContain("none since");
  });
});

describe("a restart", () => {
  it("begins with no live owner, because nothing is persisted", () => {
    // What a restart IS for this module: a fresh JS context with an empty
    // slot. The test for the property is that the slot is the only state —
    // there is no read path that could restore an owner from anywhere, which
    // is why a model still being SELECTED cannot imply one.
    claim(acquireEngine({ surface: "chat", conversationId: "c1" }));
    __resetEngineOwnerForTests();
    expect(currentEngineOwner()).toBeNull();
    expect(cancellableOwner({ surface: "chat" })).toBeNull();
    expect(engineOwnerDiagnostics().engineOwner).toContain("none");
  });
});
