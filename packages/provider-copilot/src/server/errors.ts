import * as Schema from "effect/Schema";

/**
 * What to do about a failure, and Copilot's own words for it. The user sees them, as nothing else
 * explains a request Copilot refused, so these errors deliberately repeat the text of their cause.
 */
const Detail = Schema.String.check(Schema.isMaxLength(2_000));

const fields = {
  /** What Copilot was asked to do, as a verb phrase. */
  operation: Schema.String,
  detail: Detail,
  cause: Schema.optionalKey(Schema.Defect()),
};

/** Copilot could not do one thing. Its process and the session still work. */
export class CopilotSessionError extends Schema.TaggedError<CopilotSessionError>()(
  "CopilotSessionError",
  {
    ...fields,
    /** Set when Copilot itself reported it in a `session.error`. */
    reported: Schema.optionalKey(
      Schema.Struct({
        errorType: Schema.optionalKey(Schema.String),
        errorCode: Schema.optionalKey(Schema.String),
        statusCode: Schema.optionalKey(Schema.Number),
      }),
    ),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

/** The process has to be replaced before anything works again. */
export class CopilotProcessLostError extends Schema.TaggedError<CopilotProcessLostError>()(
  "CopilotProcessLostError",
  fields,
) {
  override get message(): string {
    return this.detail;
  }
}

/** Copilot has no session of the id it was asked for. */
export class CopilotSessionMissingError extends Schema.TaggedError<CopilotSessionMissingError>()(
  "CopilotSessionMissingError",
  fields,
) {
  override get message(): string {
    return this.detail;
  }
}

export class CopilotTurnMissingError extends Schema.TaggedError<CopilotTurnMissingError>()(
  "CopilotTurnMissingError",
  { sessionId: Schema.String, turnEventId: Schema.String },
) {
  override get message(): string {
    return `Copilot session ${this.sessionId} has no turn ${this.turnEventId}.`;
  }
}

export class CopilotModelUnavailableError extends Schema.TaggedError<CopilotModelUnavailableError>()(
  "CopilotModelUnavailableError",
  { model: Schema.String },
) {
  override get message(): string {
    return `Copilot does not offer the model "${this.model}". Choose another model for this provider, then retry.`;
  }
}

const CopilotFailure = Schema.Union([
  CopilotSessionError,
  CopilotProcessLostError,
  CopilotSessionMissingError,
  CopilotModelUnavailableError,
]);
export type CopilotFailure = typeof CopilotFailure.Type;
export const isCopilotFailure = Schema.is(CopilotFailure);

/**
 * Copilot reports a used-up quota as `quota`, or as an ordinary `query` error with HTTP 402, and a
 * credit cap the user set as `session_limits`.
 */
export const isUsageLimit = ({ reported }: CopilotSessionError) =>
  reported?.errorType === "quota" ||
  reported?.errorType === "rate_limit" ||
  reported?.errorType === "session_limits" ||
  reported?.statusCode === 402 ||
  reported?.statusCode === 429;
