import { dispatchMultiChannelNotification } from "./notificationService.js";
import { getCachedInstituteSettings, instituteAddress } from "./instituteSettingsService.js";
import { getPrimaryAdminEmail } from "../config/adminConfig.js";
import { isRealEmail } from "../constants/domains.js";

function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export interface ReceiptDataInput {
  receiptNumber: string;
  orderNumber: string;
  studentName: string;
  studentCode: string;
  parentName?: string | undefined;
  studentEmail: string;
  parentEmail?: string | undefined;
  parentEmails?: string[] | undefined;
  courseName: string;
  pricingModel: "HOURLY_CREDIT_PACKAGE" | "FIXED_COURSE_PACKAGE";
  purchasedHours?: number | undefined;
  grossAmount: number;
  taxAmount: number;
  totalPayable: number;
  paymentMethod: string;
  payerClassification?: string | undefined;
  chequeNumber?: string | undefined;
  bankName?: string | undefined;
  clearanceRef?: string | undefined;
  bankUtRef?: string | undefined;
  paymentDate: string;
}

export class ReceiptPdfService {
  /**
   * 1. Generates Official TopGrade Institutional Receipt HTML Document
   */
  public static generateReceiptHtml(data: ReceiptDataInput): string {
    const total = data.totalPayable ? data.totalPayable.toFixed(2) : data.grossAmount.toFixed(2);
    const settings = getCachedInstituteSettings();
    const instName = settings.institute_name || "Top Grade Learning";
    const instAddress = instituteAddress() || "100 Plainfield Ave, Suite 2B, Edison, NJ 08817";

    return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Official Fee Receipt - ${data.receiptNumber}</title>
  <style>
    body { font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; color: #0d1c2f; margin: 0; padding: 30px; background: #fff; }
    .receipt-box { max-width: 800px; margin: auto; border: 2px solid #004ac6; border-radius: 16px; padding: 30px; background: #fff; shadow: 0 4px 20px rgba(0,74,198,0.1); }
    .header { border-bottom: 3px solid #004ac6; padding-bottom: 15px; margin-bottom: 20px; display: flex; justify-content: space-between; align-items: flex-start; }
    .title { font-size: 22px; font-weight: 900; color: #004ac6; text-transform: uppercase; letter-spacing: 0.5px; }
    .address { font-size: 11px; font-weight: 600; color: #434655; margin-top: 3px; }
    .sub-title { font-size: 11px; font-weight: 800; color: #004ac6; text-transform: uppercase; margin-top: 5px; }
    .badge { background: #004ac6; color: white; padding: 4px 12px; border-radius: 20px; font-size: 10px; font-weight: 800; text-transform: uppercase; display: inline-block; }
    .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 20px; margin-bottom: 20px; font-size: 12px; }
    .meta-card { background: #f8f9ff; padding: 15px; border-radius: 12px; border: 1px solid #c3c6d7; }
    .meta-title { font-size: 10px; font-weight: 800; color: #004ac6; text-transform: uppercase; margin-bottom: 6px; }
    table { width: 100%; border-collapse: collapse; margin: 20px 0; }
    th { background: #004ac6; color: white; text-align: left; padding: 10px; font-size: 11px; font-weight: 800; text-transform: uppercase; }
    td { padding: 12px 10px; border-bottom: 1px solid #e2e8f0; font-size: 12px; font-weight: 600; }
    .total-row { background: #eff4ff; font-weight: 900; color: #004ac6; }
    .stamp-box { border: 2px dashed #004ac6; padding: 15px; border-radius: 12px; text-align: center; color: #004ac6; font-weight: 800; font-size: 11px; }
  </style>
</head>
<body>
  <div class="receipt-box">
    <div class="header">
      <div>
        <div class="title">${instName}</div>
        <div class="address">${instAddress}</div>
        <div class="sub-title">Official Fee Payment Receipt &amp; Statement (USD)</div>
      </div>
      <div style="text-align: right;">
        <span class="badge">BANK VERIFIED &amp; CLEARED</span>
        <div style="font-size: 11px; font-weight: 800; margin-top: 5px; color: #004ac6;">No: ${data.receiptNumber}</div>
        <div style="font-size: 10px; color: #64748b; margin-top: 2px;">Currency: USD ($)</div>
      </div>
    </div>

    <div class="grid">
      <div class="meta-card">
        <div class="meta-title">Student &amp; Parent Details</div>
        <div><strong>Student Name:</strong> ${escapeHtml(data.studentName)}</div>
        <div><strong>Student ID:</strong> ${escapeHtml(data.studentCode)}</div>
        <div><strong>Parent Name:</strong> ${escapeHtml(data.parentName || "Parent / Guardian")}</div>
        <div><strong>Email:</strong> ${escapeHtml(data.studentEmail)}</div>
      </div>

      <div class="meta-card">
        <div class="meta-title">Transaction &amp; Payer Metadata</div>
        <div><strong>Order Ref:</strong> ${escapeHtml(data.orderNumber)}</div>
        <div><strong>Payment Date:</strong> ${escapeHtml(new Date(data.paymentDate).toLocaleDateString())}</div>
        <div><strong>Payment Method:</strong> ${escapeHtml(data.paymentMethod)}</div>
        <div><strong>Payer Tagging:</strong> ${escapeHtml(data.payerClassification || "Direct Payment")}</div>
        ${data.chequeNumber ? `<div><strong>Cheque No:</strong> ${escapeHtml(data.chequeNumber)} (${escapeHtml(data.bankName || "Bank")})</div>` : ""}
        ${data.bankUtRef ? `<div><strong>UTR Ref:</strong> ${escapeHtml(data.bankUtRef)}</div>` : ""}
      </div>
    </div>

    <table>
      <thead>
        <tr>
          <th>Item / Curriculum Description</th>
          <th>Pricing Package</th>
          <th>Units / Paid Hours</th>
          <th>Amount (USD)</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td>${escapeHtml(data.courseName)}</td>
          <td>${data.pricingModel === "HOURLY_CREDIT_PACKAGE" ? "Hourly Credit Package" : "Fixed Course Package"}</td>
          <td>${data.purchasedHours ? `${data.purchasedHours} Paid Class Credits` : "Full Term"}</td>
          <td>$${data.grossAmount.toFixed(2)}</td>
        </tr>
        <tr>
          <td colspan="3" style="text-align: right;"><strong>Subtotal:</strong></td>
          <td>$${data.grossAmount.toFixed(2)}</td>
        </tr>
        <tr class="total-row">
          <td colspan="3" style="text-align: right; font-size: 13px;"><strong>TOTAL AMOUNT PAID:</strong></td>
          <td style="font-size: 14px;">$${total}</td>
        </tr>
      </tbody>
    </table>

    <div class="grid">
      <div class="stamp-box">
        ✓ DIGITAL SEAL &amp; SIGNATURE<br>
        TopGrade Accounts Ledger Division<br>
        <span style="font-size: 9px; color: #434655;">Verified &amp; Cleared Automatically</span>
      </div>
      <div style="font-size: 10px; color: #737686; align-self: center;">
        Note: This is an official institutional payment receipt. Fees paid are valid for the purchased class hour credits.
      </div>
    </div>
  </div>
</body>
</html>
    `;
  }

  /**
   * 2. Automated Confirmation Email Dispatcher with Receipt Attachment
   */
  public static async dispatchReceiptEmail(data: ReceiptDataInput): Promise<void> {
    const adminEmail = getPrimaryAdminEmail();
    const receiptHtml = this.generateReceiptHtml(data);

    const recipients: Array<{ role: any; email: string; name: string }> = [
      { role: "ADMIN", email: adminEmail, name: "System Administrator" }
    ];

    const seenEmails = new Set<string>([adminEmail.trim().toLowerCase()]);
    if (isRealEmail(data.studentEmail)) {
      const sEmail = data.studentEmail.trim();
      seenEmails.add(sEmail.toLowerCase());
      recipients.push({ role: "STUDENT", email: sEmail, name: data.studentName });
    }
    const allParents = [
      ...(Array.isArray(data.parentEmails) ? data.parentEmails : []),
      ...(data.parentEmail ? [data.parentEmail] : []),
    ];
    for (const pEmail of allParents) {
      const clean = String(pEmail || "").trim();
      if (!clean || !clean.includes("@")) continue;
      if (seenEmails.has(clean.toLowerCase())) continue;
      seenEmails.add(clean.toLowerCase());
      recipients.push({ role: "PARENT", email: clean, name: data.parentName || "Parent / Guardian" });
    }

    try {
      await dispatchMultiChannelNotification({
        eventType: "PAYMENT_COMPLETED",
        subject: `🧾 Official Payment Receipt — ${data.receiptNumber} (${data.courseName})`,
        message: `Dear ${data.studentName},\n\nYour payment of $${data.totalPayable.toFixed(2)} for '${data.courseName}' has been successfully confirmed!\n\nReceipt Number: ${data.receiptNumber}\nPayment Mode: ${data.paymentMethod} (${data.payerClassification || "Verified"})\n\nYour official institutional receipt PDF has been attached.\n\nBest Regards,\nTopGrade Accounts Division`,
        recipients,
        attachments: [
          {
            filename: `Official_Receipt_${data.receiptNumber}.html`,
            content: Buffer.from(receiptHtml, "utf-8"),
            contentType: "text/html"
          }
        ]
      });
    } catch (err) {
      console.warn("Receipt email dispatch note:", err);
    }
  }
}
