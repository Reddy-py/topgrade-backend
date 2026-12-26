/**
 * Payment Provider Abstraction Layer for Top Grade CRM.
 *
 * Active payment method:
 * 1. ZELLE: Bank transfer with mandatory manual administrator verification.
 *
 * Future card payment provider (NOT active yet):
 * - Chase Paymentech (Orbital Hosted Payment Page) — awaiting official merchant
 *   account confirmation, hosted payment URL, documentation, and sandbox/prod keys.
 */

import { getCachedInstituteSettings } from "./instituteSettingsService.js";

type PaymentMethodCode = "ZELLE" | "CHASE_PAYMENTECH";

interface PaymentMethodDescriptor {
  code: PaymentMethodCode;
  name: string;
  badge: string;
  description: string;
  isAutomated: boolean;
  requiresReconciliation: boolean;
  enabled: boolean;
  comingSoon?: boolean;
}

interface PaymentProvider {
  readonly code: PaymentMethodCode;
  readonly displayName: string;
  readonly isAutomated: boolean;
  isAvailable(): boolean;
}

/**
 * Provider-neutral extension point for future Chase Paymentech Hosted Payment Page.
 * Always disabled until official merchant credentials, HPP URL, and server-side
 * verification documentation are provided by the client.
 */
export interface FutureCardCheckoutRequest {
  orderId: string;
  orderNumber: string;
  referenceCode: string;
  amountTotal: number;
  currency: string;
  customerEmail?: string | null;
}

export class ZellePaymentProvider implements PaymentProvider {
  readonly code = "ZELLE" as const;
  readonly displayName = "Zelle (Bank Transfer)";
  readonly isAutomated = false;

  isAvailable(): boolean {
    const settings = getCachedInstituteSettings();
    return settings.zelle_enabled !== false;
  }
}

export class FuturePaymentechCardProvider implements PaymentProvider {
  readonly code = "CHASE_PAYMENTECH" as const;
  readonly displayName = "Card Payment (Chase Paymentech — Coming Soon)";
  readonly isAutomated = true;

  isAvailable(): boolean {
    return false;
  }
}

/**
 * Returns available payment methods based on institute settings.
 * Only Zelle (manual admin verification) is currently active.
 * Card payments (Chase Paymentech) remain disabled ("Coming Soon").
 */
export function getAvailablePaymentMethods(): PaymentMethodDescriptor[] {
  const settings = getCachedInstituteSettings();
  const methods: PaymentMethodDescriptor[] = [];

  const zelleEnabled = settings.zelle_enabled !== false;
  if (zelleEnabled) {
    methods.push({
      code: "ZELLE",
      name: "Zelle (Bank Transfer)",
      badge: "Admin Verified",
      description:
        "Send payment through your bank app using the unique reference memo. Hours are credited after administrator bank verification.",
      isAutomated: false,
      requiresReconciliation: true,
      enabled: true,
    });
  }

  return methods;
}

/**
 * Diagnostic report of payment system status (admin-only, never exposes secrets).
 */
export function getPaymentSystemStatus(): {
  zelle_enabled: boolean;
  zelle_recipient_ready: boolean;
  manual_verification_required: boolean;
  bank_csv_import_enabled: boolean;
  bank_webhook_configured: boolean;
  card_enabled: boolean;
  card_provider: "CHASE_PAYMENTECH";
  card_status: "COMING_SOON";
  instant_token_checkout_enabled: false;
  payments_env_enabled: boolean;
} {
  const settings = getCachedInstituteSettings();
  const hasZelleRecipient = !!(settings.zelle_email || settings.zelle_phone || settings.zelle_tag);

  return {
    zelle_enabled: settings.zelle_enabled !== false,
    zelle_recipient_ready: hasZelleRecipient,
    manual_verification_required: true,
    bank_csv_import_enabled: process.env.ENABLE_BANK_CSV_IMPORT === "true",
    bank_webhook_configured: Boolean(
      (process.env.BANK_WEBHOOK_SECRET || "").trim() &&
        (process.env.BANK_WEBHOOK_SIGNATURE_HEADER || "").trim()
    ),
    card_enabled: false,
    card_provider: "CHASE_PAYMENTECH",
    card_status: "COMING_SOON",
    instant_token_checkout_enabled: false,
    payments_env_enabled: process.env.PAYMENTS_ENABLED === "true",
  };
}
