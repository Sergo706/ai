import { describe, expect, it } from "vitest";
import { validateToolLoopContext } from "../validateToolLoopContext";

describe("validateToolLoopContext — contextWindow", () => {
  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects contextWindow=%s",
    (contextWindow) => {
      expect(() => {
        validateToolLoopContext({ contextWindow, reserveTokens: 0 }, 1_000);
      }).toThrow(
        new RangeError(
          "tools.context.contextWindow must be a positive number.",
        ),
      );
    },
  );

  it("accepts a positive window larger than the reserve", () => {
    expect(() => {
      validateToolLoopContext({ contextWindow: 10, reserveTokens: 9 }, 1_000);
    }).not.toThrow();
  });
});

describe("validateToolLoopContext — reserveTokens", () => {
  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects reserveTokens=%s",
    (reserveTokens) => {
      expect(() => {
        validateToolLoopContext({ contextWindow: 1_000, reserveTokens }, 100);
      }).toThrow(
        new RangeError(
          "tools.context.reserveTokens must be a non-negative number.",
        ),
      );
    },
  );

  it("accepts a zero reserve", () => {
    expect(() => {
      validateToolLoopContext({ contextWindow: 1, reserveTokens: 0 }, 100);
    }).not.toThrow();
  });

  it("rejects a reserve equal to the window", () => {
    expect(() => {
      validateToolLoopContext({ contextWindow: 500, reserveTokens: 500 }, 1);
    }).toThrow(
      new RangeError(
        "tools.context.reserveTokens (500) must be smaller than contextWindow (500).",
      ),
    );
  });

  it("derives the default reserve from chatMaxTokens + 8192", () => {
    // 1_000 + 8_192 = 9_192 >= 9_000.
    expect(() => {
      validateToolLoopContext({ contextWindow: 9_000 }, 1_000);
    }).toThrow(
      new RangeError(
        "tools.context.reserveTokens (9192) must be smaller than contextWindow (9000).",
      ),
    );
    expect(() => {
      validateToolLoopContext({ contextWindow: 9_193 }, 1_000);
    }).not.toThrow();
  });

  it("rejects a default reserve computed from a non-finite chatMaxTokens", () => {
    expect(() => {
      validateToolLoopContext({ contextWindow: 100_000 }, Number.NaN);
    }).toThrow(
      new RangeError(
        "tools.context.reserveTokens must be a non-negative number.",
      ),
    );
  });
});

describe("validateToolLoopContext — keepRecentRounds", () => {
  it.each([-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1])(
    "rejects keepRecentRounds=%s",
    (keepRecentRounds) => {
      expect(() => {
        validateToolLoopContext(
          { contextWindow: 1_000, reserveTokens: 0, keepRecentRounds },
          1,
        );
      }).toThrow(
        new RangeError(
          "tools.context.keepRecentRounds must be a non-negative integer.",
        ),
      );
    },
  );

  it("accepts zero kept rounds", () => {
    expect(() => {
      validateToolLoopContext(
        { contextWindow: 1_000, reserveTokens: 0, keepRecentRounds: 0 },
        1,
      );
    }).not.toThrow();
  });
});

describe("validateToolLoopContext — charsPerToken", () => {
  it.each([0, -2, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects charsPerToken=%s",
    (charsPerToken) => {
      expect(() => {
        validateToolLoopContext(
          { contextWindow: 1_000, reserveTokens: 0, charsPerToken },
          1,
        );
      }).toThrow(
        new RangeError(
          "tools.context.charsPerToken must be a positive number.",
        ),
      );
    },
  );

  it("accepts a fractional positive ratio", () => {
    expect(() => {
      validateToolLoopContext(
        { contextWindow: 1_000, reserveTokens: 0, charsPerToken: 0.5 },
        1,
      );
    }).not.toThrow();
  });
});
