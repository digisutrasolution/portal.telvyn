import { z } from "zod";

/** Boundary schemas — mirror packages/contracts/openapi/telvyn.v1.yaml. */

export const LoginDto = z.object({
  email: z.string().trim().toLowerCase().email().max(320),
  password: z.string().min(1).max(128),
});

export const MfaVerifyDto = z.object({
  mfaToken: z.string().min(10).max(2048),
  code: z.string().trim().min(6).max(32),
});

/**
 * The contract marks the refresh body optional (`requestBody.required: false`):
 * cookie clients send no body at all. Express 5 leaves `req.body` undefined for a
 * bodiless request, so an absent body is normalised to `{}` before validation
 * (AUTH-REFRESH-001 — previously a bodiless cookie refresh failed with 400 and a
 * page reload signed the user out). Any body that IS present is still validated
 * strictly; `null` or a non-object body is rejected.
 */
export const RefreshDto = z.preprocess(
  (value) => (value === undefined ? {} : value),
  z.object({
    refreshToken: z.string().min(16).max(512).optional(),
  }),
);

export const PasswordResetRequestDto = z.object({
  email: z.string().trim().toLowerCase().email().max(320),
});

export const PasswordResetConfirmDto = z.object({
  token: z.string().min(16).max(512),
  newPassword: z.string().min(12, "Password must be at least 12 characters").max(128),
});

export const EmailVerifyConfirmDto = z.object({
  token: z.string().min(16).max(512),
});

export const MfaEnableDto = z.object({
  code: z.string().trim().regex(/^\d{6}$/, "6-digit code required"),
});

export const MfaDisableDto = z.object({
  password: z.string().min(1).max(128),
  code: z.string().trim().min(6).max(32),
});

export type LoginInput = z.infer<typeof LoginDto>;
export type MfaVerifyInput = z.infer<typeof MfaVerifyDto>;
export type RefreshInput = z.infer<typeof RefreshDto>;
export type PasswordResetRequestInput = z.infer<typeof PasswordResetRequestDto>;
export type PasswordResetConfirmInput = z.infer<typeof PasswordResetConfirmDto>;
export type EmailVerifyConfirmInput = z.infer<typeof EmailVerifyConfirmDto>;
export type MfaEnableInput = z.infer<typeof MfaEnableDto>;
export type MfaDisableInput = z.infer<typeof MfaDisableDto>;

/**
 * Financial step-up issuance (Phase 13-2B S5; ADR-0025 I4). Purpose is checked
 * against STEP_UP_PURPOSES; `operation` carries the immutable details of the ONE
 * protected request the grant is for (validated per purpose by the
 * authentication service, which binds the grant and its attestation to their
 * digest).
 */
export const StepUpIssueDto = z
  .object({
    purpose: z.string().regex(/^[a-z][a-z0-9_.]{2,63}$/),
    operation: z.record(z.unknown()),
    code: z.string().trim().regex(/^\d{6}$/),
    /** ADR-0026 F9: required (both) for prepaid.funding.request / .approve, absent otherwise. */
    confirmationId: z.string().uuid().optional(),
    confirmationCode: z.string().trim().regex(/^\d{8}$/).optional(),
  })
  .strict()
  .refine((v) => (v.confirmationId === undefined) === (v.confirmationCode === undefined), {
    message: "confirmationId and confirmationCode go together",
  });
export type StepUpIssueInput = z.infer<typeof StepUpIssueDto>;
