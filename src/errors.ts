/**
 * k9o-infobip: platform error codes and the Infobip error mapping.
 *
 * The extension keys on Infobip's numeric error ids, never on names or descriptions. `INFOBIP_*` codes are the extension-typed
 * namespace; the K9O_MESSAGING_ codes are the platform's, the ones `k9o.messaging.send` names. A provider
 * failure reaches the caller as K9O_MESSAGING_PROVIDER_UNAVAILABLE with `context.reason`; there is no provider-error or
 * duplicate-send code, a repeated send id returns the original acceptance.
 */

export const InfobipErrorCode = {
  K9O_MESSAGING_INVALID_RECIPIENT: "K9O_MESSAGING_INVALID_RECIPIENT",
  K9O_MESSAGING_DESTINATION_SUPPRESSED: "K9O_MESSAGING_DESTINATION_SUPPRESSED",
  K9O_MESSAGING_PROVIDER_UNAVAILABLE: "K9O_MESSAGING_PROVIDER_UNAVAILABLE",
  K9O_MESSAGING_TEMPLATE_REQUIRED: "K9O_MESSAGING_TEMPLATE_REQUIRED",
  INFOBIP_KEY_INVALID: "INFOBIP_KEY_INVALID",
  INFOBIP_SENDER_REJECTED: "INFOBIP_SENDER_REJECTED",
  INFOBIP_ACCOUNT_HOST_INVALID: "INFOBIP_ACCOUNT_HOST_INVALID",
  INFOBIP_SENDER_DOMAIN_UNVERIFIED: "INFOBIP_SENDER_DOMAIN_UNVERIFIED",
  INFOBIP_TEMPLATE_REJECTED: "INFOBIP_TEMPLATE_REJECTED",
  /** A request this extension refuses before calling Infobip (a missing subject, a sender not configured, markup in voice text). Name not in the spec's table. */
  INFOBIP_INVALID_PARAMETER: "INFOBIP_INVALID_PARAMETER",
  /** A direct email send that breaks a rule of spec 7.6, refused before Infobip is called; `context.reason` is an EmailInvalidReason. */
  INFOBIP_EMAIL_INVALID: "INFOBIP_EMAIL_INVALID",
} as const;

export type InfobipErrorCode = (typeof InfobipErrorCode)[keyof typeof InfobipErrorCode];

/** The closed list of `context.reason` values a provider failure carries. */
export const ProviderFailureReason = {
  /** Transport error or timeout; the send may have been accepted. */
  unreachable: "provider_unreachable",
  /** 5xx; unclear. */
  serverError: "provider_server_error",
  /** 429 after the bounded retries. */
  rateLimited: "provider_rate_limited",
  /** 401 or 403 from Infobip: the platform-supplied credential was refused. */
  unauthorized: "provider_unauthorized",
  /** A definitive refusal: a 4xx other than 401, 403 and 429, or a message Infobip refused or dropped at once. */
  rejected: "provider_rejected",
  /** A repeated send id whose original attempt never got an answer. */
  outcomeUnknown: "send_outcome_unknown",
} as const;

export type ProviderFailureReason = (typeof ProviderFailureReason)[keyof typeof ProviderFailureReason];

/** The closed `context.reason` values of INFOBIP_EMAIL_INVALID. */
export const EmailInvalidReason = {
  recipientsOverLimit: "recipients_over_limit",
  subjectInvalid: "subject_invalid",
  htmlTooLarge: "html_too_large",
  attachmentTooLarge: "attachment_too_large",
  attachmentCount: "attachment_count",
  attachmentTypeBlocked: "attachment_type_blocked",
  templateWithContent: "template_with_content",
  headerNotAllowed: "header_not_allowed",
  replyToInvalid: "reply_to_invalid",
  trackingNotAllowed: "tracking_not_allowed",
  /** The whole send is over the credentialed-send limit (512 KiB). */
  requestTooLarge: "request_too_large",
} as const;

export type EmailInvalidReason = (typeof EmailInvalidReason)[keyof typeof EmailInvalidReason];

export type InfobipError = {
  code: InfobipErrorCode;
  httpStatus: number;
  /** True only after an explicit rate-limit answer: nothing was sent, the claim was released, the same send may be tried again. */
  retryable: boolean;
  message: string;
  /** Infobip's numeric error id as text, when there was one. */
  infobipId?: string;
  /** Present on a provider failure: the closed `reason`, and the provider's own code (`provider_code`) when there is one. */
  context?: { reason: ProviderFailureReason | EmailInvalidReason; provider_code?: string };
};

const HTTP_STATUS: Record<InfobipErrorCode, number> = {
  K9O_MESSAGING_INVALID_RECIPIENT: 422,
  K9O_MESSAGING_DESTINATION_SUPPRESSED: 403,
  K9O_MESSAGING_PROVIDER_UNAVAILABLE: 502,
  K9O_MESSAGING_TEMPLATE_REQUIRED: 422,
  INFOBIP_KEY_INVALID: 401,
  INFOBIP_SENDER_REJECTED: 403,
  INFOBIP_ACCOUNT_HOST_INVALID: 409,
  INFOBIP_SENDER_DOMAIN_UNVERIFIED: 409,
  INFOBIP_TEMPLATE_REJECTED: 422,
  INFOBIP_INVALID_PARAMETER: 422,
  INFOBIP_EMAIL_INVALID: 422,
};

export function makeError(
  code: InfobipErrorCode,
  message: string,
  opts: { retryable?: boolean; infobipId?: string; reason?: ProviderFailureReason; emailReason?: EmailInvalidReason; providerCode?: string } = {},
): InfobipError {
  const providerCode = opts.providerCode ?? opts.infobipId;
  return {
    code,
    httpStatus: HTTP_STATUS[code],
    retryable: opts.retryable === true,
    message,
    ...(opts.infobipId !== undefined && opts.infobipId !== "" ? { infobipId: opts.infobipId } : {}),
    ...(opts.emailReason !== undefined
      ? { context: { reason: opts.emailReason } }
      : opts.reason !== undefined
      ? { context: { reason: opts.reason, ...(providerCode !== undefined && providerCode !== "" ? { provider_code: providerCode } : {}) } }
      : {}),
  };
}

/**
 * Maps an Infobip numeric error id (a report's `error.id`, or the status id of a message refused in the send response) to the
 * platform error. Returns undefined for an id this table does not know, so the caller decides by HTTP status.
 *   SMS:       603, 573 provisional opt-out blocks (section 7.5; whether a blocklist hit is 603 is not confirmed).
 *   Email:     6006, 6034, 6035, 6036, 6057, 6058 (section 7.6).
 *   WhatsApp:  7002, 351, 7030, 7032, 7033, 7034, 7036, 7037, 7038 (section 7.7).
 * No Infobip error is stated for a non-approved template, a parameter mismatch or an out-of-window free-form send.
 */
export function mapInfobipErrorId(id: number | undefined): InfobipError | undefined {
  if (id === undefined) return undefined;
  const infobipId = String(id);
  switch (id) {
    case 6006:
    case 7002:
    case 351:
      return makeError("K9O_MESSAGING_INVALID_RECIPIENT", "Infobip rejected the destination as invalid.", { infobipId, reason: ProviderFailureReason.rejected });
    case 603:
    case 573:
    case 6034:
    case 6035:
    case 7033:
    case 7030:
      return makeError("K9O_MESSAGING_DESTINATION_SUPPRESSED", "The destination has opted out or is suppressed.", { infobipId, reason: ProviderFailureReason.rejected });
    case 6036:
      return makeError("INFOBIP_SENDER_DOMAIN_UNVERIFIED", "The email sending domain is not verified or active in Infobip.", { infobipId, reason: ProviderFailureReason.rejected });
    case 6057:
    case 6058:
    case 7032:
    case 7036:
    case 7037:
      return makeError("K9O_MESSAGING_PROVIDER_UNAVAILABLE", "Infobip cannot deliver this message right now.", { infobipId, reason: ProviderFailureReason.rejected });
    case 7034:
    case 7038:
      return makeError("INFOBIP_SENDER_REJECTED", "The sender is not registered or not allowed for this destination.", { infobipId, reason: ProviderFailureReason.rejected });
    default:
      return undefined;
  }
}

/** Maps a failed HTTP answer. `errorId` is the Infobip id when the body carried one the extension could read. */
export function mapHttpFailure(httpStatus: number, errorId: number | undefined, whatsappTemplate: boolean): InfobipError {
  const byId = mapInfobipErrorId(errorId);
  if (byId !== undefined) return byId;
  const infobipId = errorId !== undefined ? String(errorId) : undefined;
  const opts = infobipId !== undefined ? { infobipId } : {};
  if (httpStatus === 401 || httpStatus === 403) {
    return makeError("INFOBIP_KEY_INVALID", "Infobip refused the API key or its scope. Reconnect it.", { ...opts, reason: ProviderFailureReason.unauthorized });
  }
  if (httpStatus === 429) {
    return makeError("K9O_MESSAGING_PROVIDER_UNAVAILABLE", "Infobip is rate limiting this account. Try again shortly.", {
      ...opts,
      retryable: true,
      reason: ProviderFailureReason.rateLimited,
    });
  }
  if (httpStatus >= 500) {
    return makeError("K9O_MESSAGING_PROVIDER_UNAVAILABLE", "Infobip is unavailable. Try again shortly.", { ...opts, reason: ProviderFailureReason.serverError });
  }
  if (whatsappTemplate) return makeError("INFOBIP_TEMPLATE_REJECTED", "Infobip refused the template send.", { ...opts, reason: ProviderFailureReason.rejected });
  return makeError("K9O_MESSAGING_PROVIDER_UNAVAILABLE", `Infobip rejected the request${infobipId !== undefined ? ` (Infobip id ${infobipId})` : ""}.`, {
    ...opts,
    reason: ProviderFailureReason.rejected,
  });
}
