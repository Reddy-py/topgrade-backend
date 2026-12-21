import express from "express";
import { supabaseAdmin } from "../supabase.js";
import { authenticateJwt } from "../middleware/auth.js";
import type { AuthenticatedRequest } from "../middleware/auth.js";
import { authorizePermission } from "../middleware/authorize.js";
import { getAccessScope, allowsStudent } from "../services/accessScope.js";
import { dispatchMultiChannelNotification } from "../services/notificationService.js";

const router = express.Router();

export let inMemoryPayments: any[] = [];

// GET: Fetch fee records with RBAC & ownership filtering
router.get("/list", authenticateJwt, authorizePermission("fees.view"), async (req: AuthenticatedRequest, res) => {
  try {
    const user = req.user!;
    let query = supabaseAdmin.from("fees").select("*");

    // Admin sees every fee record. Anyone else sees only the fees of their own students.
    let scope: Awaited<ReturnType<typeof getAccessScope>> | null = null;
    if (user.role !== "ADMIN") {
      scope = await getAccessScope(user);
      const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      const studentIds = Array.from(scope.studentKeys).filter(k => uuid.test(k));
      if (studentIds.length === 0) {
        res.status(200).json({ success: true, data: [] });
        return;
      }
      query = query.in("student_id", studentIds);
    }

    const { data, error } = await query.order("payment_date", { ascending: false });

    const formattedDbFees = (data || []).map((f: any) => ({
      id: f.id,
      receipt_number: `REC-${(f.id || "").slice(0, 8).toUpperCase()}`,
      student_id: f.student_id,
      student_name: f.student_name,
      original_amount: Number(f.amount_paid) || 0,
      discount_amount: 0,
      amount_paid: Number(f.amount_paid) || 0,
      final_payable_amount: Number(f.amount_paid) || 0,
      payment_method: "bank_transfer_neft",
      fee_type: f.fee_type || "Tuition Fee",
      payment_date: f.payment_date || f.created_at,
      status: f.status || "Completed"
    }));

    const allFees = [...formattedDbFees];
    for (const mem of inMemoryPayments) {
      if (scope && !allowsStudent(scope, mem.student_id, mem.studentId)) continue;
      if (!allFees.some(f => f.id === mem.id)) {
        allFees.push(mem);
      }
    }

    res.status(200).json({ success: true, data: allFees });
  } catch (error: any) {
    res.status(200).json({ success: true, data: req.user?.role === "ADMIN" ? inMemoryPayments : [] });
  }
});

// POST: Process Fee Payment with Multi-Method, Cheque Scanning & Discount Ledger
export const payFeeHandler = async (req: AuthenticatedRequest, res: express.Response) => {
  const p = req.body;

  try {
    const receiptNumber = `REC-2026-${Math.floor(100000 + Math.random() * 900000)}`;
    const originalAmount = parseFloat(p.amountPaid) || parseFloat(p.originalAmount) || 0;
    const discountAmount = parseFloat(p.discountAmount) || 0;
    const finalPayable = Math.max(0, originalAmount - discountAmount);

    const paymentMethod = p.paymentMethod || "bank_transfer_neft";
    const isCheque = paymentMethod.toLowerCase() === "cheque";

    const paymentRecord = {
      id: `pay-${Date.now()}`,
      receipt_number: receiptNumber,
      student_id: p.studentId || null,
      student_name: p.studentName || "Student",
      original_amount: originalAmount,
      discount_amount: discountAmount,
      amount_paid: finalPayable,
      final_payable_amount: finalPayable,
      payment_method: paymentMethod,
      fee_type: p.feeType || "Tuition Fee",
      transaction_ref: p.transactionRef || (isCheque ? p.chequeNumber : `TXN-${Date.now()}`),
      
      // Cheque Metadata
      cheque_number: isCheque ? p.chequeNumber || null : null,
      bank_name: isCheque ? p.bankName || null : null,
      clearance_ref: isCheque ? p.clearanceRef || null : null,
      cheque_image_url: isCheque ? p.chequeImageUrl || null : null,

      payment_date: new Date().toISOString(),
      status: isCheque ? "Pending Clearance" : "Completed",
      recorded_by: req.user!.id,
      created_at: new Date().toISOString()
    };

    let savedData = paymentRecord;

    // Persist directly into Supabase 'fees' table (sole writer)
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(p.studentId || "");
    const supabaseFeeRow = {
      student_id: isUuid ? p.studentId : null,
      student_name: p.studentName || "Student",
      fee_type: p.feeType || "Tuition Fee",
      amount_paid: finalPayable,
      payment_date: new Date().toISOString(),
      status: isCheque ? "Pending Clearance" : "Completed"
    };

    const { data, error } = await supabaseAdmin
      .from("fees")
      .insert([supabaseFeeRow])
      .select()
      .single();

    if (!error && data) {
      savedData = {
        ...paymentRecord,
        id: data.id,
        receipt_number: receiptNumber
      };
    } else if (error) {
      const msg = String(error.message || "");
      const isInfraMissing =
        error.code === "42P01" ||
        msg.includes("schema cache") ||
        msg.includes("fetch failed");
      if (!isInfraMissing) {
        return res.status(500).json({ success: false, message: `Failed to persist fee payment: ${msg}` });
      }
      console.warn("Notice: Supabase fee insert fallback:", msg);
      inMemoryPayments.unshift(paymentRecord);
    }

    // Auto-dispatch Branded HTML Gmail Payment Receipt
    const adminEmail = process.env.ADMIN_EMAIL || "tglbiz101@gmail.com";
    const recipientEmail = p.parentEmail || p.studentEmail || adminEmail;

    await dispatchMultiChannelNotification({
      eventType: "ADMISSION_INQUIRY",
      subject: `🧾 Official Payment Receipt [${receiptNumber}] — TopGrade CRM`,
      message: `Dear ${p.studentName || "Student / Parent"},\n\nPayment has been successfully recorded at TopGrade CRM!\n\n📋 Receipt Dossier:\n• Receipt Number: ${receiptNumber}\n• Fee Type: ${p.feeType || "Tuition Fee"}\n• Original Payable: $${originalAmount.toFixed(2)}\n• Promotional Discount: -$${discountAmount.toFixed(2)}\n• Net Amount Paid: $${finalPayable.toFixed(2)}\n• Payment Mode: ${paymentMethod.toUpperCase()}\n${isCheque ? `• Cheque Number: ${p.chequeNumber || "N/A"}\n• Bank Name: ${p.bankName || "N/A"}\n• Clearance Reference: ${p.clearanceRef || "Pending Verification"}\n` : ""}• Date: ${new Date().toLocaleDateString()}\n\nThank you for your prompt settlement!`,
      recipients: [
        { role: "PARENT", email: recipientEmail, name: p.studentName || "Parent" },
        { role: "ADMIN", email: adminEmail, name: "System Administrator" }
      ]
    });

    res.status(201).json({
      success: true,
      message: `Payment receipt ${receiptNumber} generated successfully! Receipt emailed to ${recipientEmail}.`,
      data: savedData
    });
  } catch (error: any) {
    console.error("Payment Processing Error:", error);
    res.status(500).json({ success: false, message: error.message });
  }
};

router.post("/pay", authenticateJwt, authorizePermission("fees.pay"), payFeeHandler);

export default router;
