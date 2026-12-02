const { createNotification } = require("./notificationsController");
const { getDb } = require("../config/firebase");
const { v4: uuidv4 } = require("uuid");
const https = require("https");
const { flw } = require("../utils/flutterwave");
const { Resend } = require('resend');
const resend = new Resend(process.env.RESEND_API_KEY);
// ─── Constants ────────────────────────────────────────────────────────────────
const NGN_RATE         = 1500;
const REGISTRATION_FEE = 4500 / NGN_RATE;  // = $3.00
const WELCOME_BONUS    = 0;
const TASK_REWARD      = 0.17;
const REFERRAL_BONUS   = 1.33;
const MIN_WITHDRAWAL = 5250 / NGN_RATE;  // = $3.50
const WITHDRAWAL_FEE = 200 / NGN_RATE;  // ₦200 = ~$0.133
// const MIN_WITHDRAWAL = 98 / NGN_RATE;  // ~₦200, just for testing
// const WITHDRAWAL_FEE = 20 / NGN_RATE;  // ₦200 = ~$0.133
const PAYSTACK_SECRET  = process.env.PAYSTACK_SECRET_KEY;
const ACTIVATION_LOCKED_BONUS = 5000 / NGN_RATE; // ₦5000 = $3.33, locked until first gift card is approved

const ACTIVATION_NGN   = Number(process.env.ACTIVATION_NGN)   || 4500;
const REACTIVATION_NGN = Number(process.env.REACTIVATION_NGN) || 1000;

const uidFromRef = (txRef, prefix) => {
  const m = new RegExp(`^${prefix}(.+)-\\d{10,}$`).exec(String(txRef || ""));
  return m ? m[1] : null;
};
// ─── Helper: call Paystack API ────────────────────────────────────────────────
const paystackRequest = (method, path, body) => {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: "api.paystack.co",
      port:     443,
      path,
      method,
      headers: {
        Authorization: `Bearer ${PAYSTACK_SECRET}`,
        "Content-Type": "application/json",
      },
    };
    const req = https.request(options, res => {
      let data = "";
      res.on("data", chunk => data += chunk);
      res.on("end", () => {
        try { resolve(JSON.parse(data)); }
        catch (e) { reject(new Error("Invalid JSON from Paystack: " + data)); }
      });
    });
    req.on("error", reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
};

// ─── GET NIGERIAN BANKS LIST ──────────────────────────────────────────────────
exports.getBanks = async (req, res) => {
  try {
    const { data } = await flw.get("/banks/NG");
    if (data.status !== "success") throw new Error("Bank list fetch failed");
    const banks = data.data
      .map(b => ({ id: b.id, name: b.name, code: b.code }))
      .sort((a, b) => a.name.localeCompare(b.name));
    return res.status(200).json({ success: true, data: { banks } });
  } catch (err) {
    console.error("Get banks error:", err.response?.data || err.message);
    return res.status(500).json({ success: false, message: "Failed to fetch banks." });
  }
};

exports.verifyAccount = async (req, res) => {
  try {
    const { accountNumber, bankCode } = req.body;
    if (!accountNumber || !bankCode) {
      return res.status(400).json({ success: false, message: "Account number and bank code are required." });
    }
    const { data } = await flw.post("/accounts/resolve", {
      account_number: accountNumber,
      account_bank: bankCode,
    });
    if (data.status !== "success") {
      return res.status(400).json({ success: false, message: data.message || "Could not verify account." });
    }
    return res.status(200).json({
      success: true,
      data: { accountName: data.data.account_name, accountNumber },
    });
  } catch (err) {
    console.error("Verify account error:", err.response?.data || err.message);
    return res.status(200).json({
      success: true,
      data: { accountName: "— Verify on payout —", accountNumber: req.body.accountNumber },
    });
  }
};

// ─── REQUEST WITHDRAWAL (Paystack Transfer) ───────────────────────────────────
exports.requestWithdrawal = async (req, res) => {
  try {
    const { amount, accountNumber, bankCode, bankName, accountName } = req.body;
    const db  = getDb();
    const uid = req.user.uid;

    // ── 1. Validate inputs ──────────────────────────────────────────────────
    if (!amount || parseFloat(amount) < MIN_WITHDRAWAL) {
      return res.status(400).json({
        success: false,
        message: `Minimum withdrawal is $${MIN_WITHDRAWAL.toFixed(2)}.`,
      });
    }
    if (!accountNumber || !bankName || !accountName) {
      return res.status(400).json({ success: false, message: "All bank details are required." });
    }

    // ── 2. Load user and check balance ──────────────────────────────────────
    const userDoc = await db.collection("users").doc(uid).get();
    if (!userDoc.exists) {
      return res.status(404).json({ success: false, message: "User not found." });
    }
    const user = userDoc.data();

    if ((user.balance || 0) < parseFloat(amount)) {
      return res.status(400).json({ success: false, message: "Insufficient balance." });
    }

    const withdrawAmt    = parseFloat(amount);
    const amountAfterFee = withdrawAmt - WITHDRAWAL_FEE;
    const amountNGN      = amountAfterFee * NGN_RATE;

    // ── 3. Deduct balance immediately (hold the funds) ──────────────────────
    await db.collection("users").doc(uid).update({
      balance:   (user.balance || 0) - withdrawAmt,
      updatedAt: new Date(),
    });

    // ── 4. Save withdrawal request as "pending" — no Paystack transfer yet ──
    const paymentRef = await db.collection("payments").add({
      userId:        uid,
      username:      user.username,
      email:         user.email,
      amount:        withdrawAmt,
      amountAfterFee,
      amountNGN,
      accountNumber,
      bankCode:      bankCode || "",
      bankName,
      accountName,
      status:        "pending",   // ← admin must approve before transfer fires
      createdAt:     new Date(),
      updatedAt:     new Date(),
    });

    // ── 5. Log transaction ──────────────────────────────────────────────────
    await db.collection("transactions").add({
      userId:      uid,
      type:        "withdrawal",
      description: `Withdrawal request to ${bankName} - ${accountName}`,
      amount:      -withdrawAmt,
      status:      "pending",
      paymentId:   paymentRef.id,
      createdAt:   new Date(),
    });

    // ── 6. Notify user ──────────────────────────────────────────────────────
    await createNotification(uid, {
      title: "💸 Withdrawal Request Received",
      body:  `Your withdrawal of $${amountAfterFee.toFixed(2)} (₦${amountNGN.toLocaleString()}) to ${bankName} is being reviewed. You'll receive it within 24 hours.`,
      type:  "paymentAlerts",
    });

    return res.status(201).json({
      success: true,
      message: `Withdrawal request submitted! You'll receive $${amountAfterFee.toFixed(2)} (₦${amountNGN.toLocaleString()}) in your ${bankName} account within 24 hours.`,
      data: { paymentId: paymentRef.id, status: "pending" },
    });

  } catch (err) {
    console.error("Withdrawal error:", err);
    return res.status(500).json({ success: false, message: "Failed to submit withdrawal request. Please try again." });
  }
};

exports.createCheckout = async (req, res) => {
  try {
    const { userId, email } = req.body;
    const db = getDb();

    const userDoc = await db.collection("users").doc(userId).get();
    if (!userDoc.exists) {
      return res.status(404).json({ success: false, message: "User not found." });
    }
    const user = userDoc.data();
    if (user.isActivated) {
      return res.status(400).json({ success: false, message: "Account already activated." });
    }

    const tx_ref = `PE-ACT-${userId}-${Date.now()}`;

    const { data } = await flw.post("/payments", {
      tx_ref,
      amount: ACTIVATION_NGN,   
      currency: "NGN",
      redirect_url: `${process.env.CLIENT_URL}/payment-success`,
      customer: { email, name: `${user.firstName || ""} ${user.lastName || ""}`.trim() || email },
      customizations: { title: "PromoEarn Activation", description: "One-time account activation fee" },
      meta: { userId, purpose: "activation", tx_ref },
    });

    if (data.status !== "success") {
      console.error("Flutterwave init error:", data);
      return res.status(400).json({ success: false, message: data.message || "Failed to initialize payment." });
    }

    await db.collection("users").doc(userId).update({ pendingActivationRef: tx_ref, updatedAt: new Date() });

    return res.status(200).json({ success: true, url: data.data.link, reference: tx_ref });
  } catch (err) {
    console.error("Create checkout error:", err.response?.data || err.message);
    return res.status(500).json({ success: false, message: "Failed to create payment." });
  }
};

const activateUserFromPayment = async (db, userId) => {
  const userRef = db.collection("users").doc(userId);
  let user, justActivated = false;

  await db.runTransaction(async (t) => {
    const snap = await t.get(userRef);
    if (!snap.exists) throw new Error("User not found");
    user = { uid: snap.id, ...snap.data() };
    if (user.isActivated) return;
    t.update(userRef, { isActivated: true, pendingActivationRef: null, updatedAt: new Date() });
    justActivated = true;
  });

  if (!justActivated) return user;
  await db.collection("transactions").add({
    userId, type: "registration", description: "Registration fee (Flutterwave)",
    amount: -REGISTRATION_FEE, status: "completed", createdAt: new Date(),
  });

  if (user.referredBy) {
    const referrerDoc = await db.collection("users").doc(user.referredBy).get();
    if (referrerDoc.exists) {
      const referrer = referrerDoc.data();
      await db.collection("users").doc(user.referredBy).update({
        balance: (referrer.balance || 0) + REFERRAL_BONUS,
        totalEarned: (referrer.totalEarned || 0) + REFERRAL_BONUS,
        referralsCount: (referrer.referralsCount || 0) + 1,
        updatedAt: new Date(),
      });
      await db.collection("transactions").add({
        userId: user.referredBy, type: "referral",
        description: `Referral bonus from @${user.username}`,
        amount: REFERRAL_BONUS, status: "completed", createdAt: new Date(),
      });
      await createNotification(user.referredBy, {
        title: "💰 Referral Bonus Earned!",
        body: `@${user.username} just activated their account. $${REFERRAL_BONUS.toFixed(2)} has been added!`,
        type: "referralAlerts",
      });
    }
  }

  await createNotification(userId, {
    title: "🎉 Account Activated!",
    body: `Welcome to PromoEarn! Your account is now fully active — start completing tasks to earn.`,
    type: "paymentAlerts",
  });

  return { ...user, balance: (user.balance || 0)};
};

const reactivateUserFromPayment = async (db, userId) => {
  const userDoc = await db.collection("users").doc(userId).get();
  if (!userDoc.exists) throw new Error("User not found");
  const user = { uid: userDoc.id, ...userDoc.data() };
  if (!user.isBanned) return user;

  await db.collection("users").doc(userId).update({
    isBanned: false,
    bannedReason: null,
    bannedAt: null,
    reactivationToken: null,
    reactivationTokenExpiry: null,
    pendingReactivationRef: null,
    reactivatedAt: new Date(),
    updatedAt: new Date(),
  });

  await createNotification(userId, {
    title: "🎉 Account Reactivated!",
    body: "Your payment was confirmed. Your account is fully restored — start earning again!",
    type: "paymentAlerts",
  });

  return { ...user, isBanned: false };
};

const settleCampaignPayment = async (db, txData) => {
  const snap = await db.collection("campaigns")
    .where("paymentRef", "==", txData.tx_ref).limit(1).get();
  if (snap.empty) throw new Error("Campaign not found for this payment");

  const ref = snap.docs[0].ref;
  const c   = snap.docs[0].data();

  if (txData.currency !== "NGN" || Number(txData.amount) < Number(c.amountNGN || 0)) {
    throw new Error("Payment amount mismatch");
  }

  const justPaid = await db.runTransaction(async (t) => {
    const s = await t.get(ref);
    if (s.data().paymentStatus === "paid") return false;       // verify + webhook both fire
    t.update(ref, {
      status: "paid", paymentStatus: "paid",
      paidAt: new Date(), updatedAt: new Date(),
    });
    return true;
  });

  if (justPaid) {
    await createNotification(c.submittedBy, {
      title: "📢 Payment Received",
      body: `We received your payment for "${c.brandName}". It's now in review.`,
      type: "paymentAlerts",
    });
  }
  return { campaignId: ref.id };
};

const settleFlutterwaveTransaction = async (db, txData) => {
  const ref  = String(txData.tx_ref || "");
  const meta = txData.meta || {};

  if (ref.startsWith("PE-BOOST-")) {
    const { settleBoostPayment } = require("./boostController");
    return { purpose: "boost", result: await settleBoostPayment(txData) };
  }
  if (ref.startsWith("PE-CAMP-")) {
    return { purpose: "campaign", result: await settleCampaignPayment(db, txData) };
  }

  const actUid = uidFromRef(ref, "PE-ACT-") || (meta.purpose === "activation" ? meta.userId : null);
  if (actUid) {
    if (txData.currency !== "NGN" || Number(txData.amount) < ACTIVATION_NGN) throw new Error("Activation amount mismatch");
    return { purpose: "activation", result: await activateUserFromPayment(db, actUid) };
  }

  const reUid = uidFromRef(ref, "PE-REACT-") || (meta.purpose === "reactivation" ? meta.userId : null);
  if (reUid) {
    if (txData.currency !== "NGN" || Number(txData.amount) < REACTIVATION_NGN) throw new Error("Reactivation amount mismatch");
    return { purpose: "reactivation", result: await reactivateUserFromPayment(db, reUid) };
  }

  throw new Error("Unrecognized payment reference: " + ref);
};
// ─── VERIFY PAYMENT & ACTIVATE ACCOUNT ───────────────────────────────────────
// ─── VERIFY PAYMENT & ACTIVATE ACCOUNT ───────────────────────────────────────
exports.verifyPayment = async (req, res) => {
  try {
    const { reference } = req.body;
    const db  = getDb();
    const uid = req.user?.uid;

    const { data: verifyRes } = await flw.get(
      `/transactions/verify_by_reference?tx_ref=${encodeURIComponent(reference)}`
    );

    console.log("FLW verify response:", JSON.stringify(verifyRes));

    if (verifyRes.status !== "success" || verifyRes.data.status !== "successful") {
      return res.status(400).json({ success: false, message: "Payment not completed yet." });
    }

    let outcome;
    try {
      outcome = await settleFlutterwaveTransaction(db, verifyRes.data);
    } catch (settleErr) {
      console.error("settleFlutterwaveTransaction failed, trying fallback:", settleErr.message);

      // Fallback: Flutterwave doesn't always echo `meta` back on verify.
      // Trust the reference if it matches this authenticated user's own
      // pending activation/reactivation ref instead of relying on meta.
      if (uid) {
        const userDoc = await db.collection("users").doc(uid).get();
        const user = userDoc.exists ? userDoc.data() : null;
        if (user?.pendingActivationRef === reference) {
          outcome = { purpose: "activation", result: await activateUserFromPayment(db, uid) };
        } else if (user?.pendingReactivationRef === reference) {
          outcome = { purpose: "reactivation", result: await reactivateUserFromPayment(db, uid) };
        }
      }
      if (!outcome) throw settleErr;
    }

    if (outcome.purpose === "activation") {
      return res.status(200).json({
        success: true,
        message: "Account activated! 🎉",
        data: { balance: outcome.result.balance },
      });
    }
    return res.status(200).json({
      success: true,
      message: "Payment confirmed. Your campaign is now in review.",
      data: outcome,
    });
  } catch (err) {
    console.error("Verify payment error:", err.response?.data || err.message);
    return res.status(500).json({ success: false, message: "Failed to verify payment." });
  }
};

// ─── GET USER TRANSACTIONS ────────────────────────────────────────────────────
exports.getTransactions = async (req, res) => {
  try {
    const db  = getDb();
    const uid = req.user.uid;

    const snap = await db.collection("transactions")
      .where("userId", "==", uid)
      .get();

    const transactions = snap.docs
      .map(doc => ({ id: doc.id, ...doc.data() }))
      .sort((a, b) => (b.createdAt?._seconds || 0) - (a.createdAt?._seconds || 0));

    return res.status(200).json({ success: true, data: { transactions } });
  } catch (err) {
    console.error("Get transactions error:", err);
    return res.status(500).json({ success: false, message: "Failed to fetch transactions." });
  }
};

// ─── PAYSTACK WEBHOOK ─────────────────────────────────────────────────────────
exports.paystackWebhook = async (req, res) => {
  try {
    const crypto = require("crypto");
    const secret = process.env.PAYSTACK_WEBHOOK_SECRET || PAYSTACK_SECRET;

    const hash = crypto
      .createHmac("sha512", secret)
      .update(req.body)
      .digest("hex");

    if (hash !== req.headers["x-paystack-signature"]) {
      return res.status(401).send("Invalid signature");
    }

    // Respond 200 immediately so Paystack doesn't retry
    res.status(200).json({ received: true });
    const { event, data } = JSON.parse(req.body.toString());
    const db = getDb();

    // ── charge.success: activate account if not yet activated ──────────────
    if (event === "charge.success") {
      const userId = data.metadata?.userId;
      if (!userId) return;

      const userDoc = await db.collection("users").doc(userId).get();
      if (!userDoc.exists || userDoc.data().isActivated) return;

      const user = userDoc.data();

      await db.collection("users").doc(userId).update({
        isActivated: true,
        balance:     (user.balance || 0) + WELCOME_BONUS,
        totalEarned: (user.totalEarned || 0) + WELCOME_BONUS,
        updatedAt:   new Date(),
      });

      await db.collection("transactions").add({
        userId,
        type:        "bonus",
        description: "Welcome bonus (webhook)",
        amount:      WELCOME_BONUS,
        status:      "completed",
        createdAt:   new Date(),
      });

      if (user.referredBy) {
        const referrerDoc = await db.collection("users").doc(user.referredBy).get();
        if (referrerDoc.exists) {
          const referrer = referrerDoc.data();
          await db.collection("users").doc(user.referredBy).update({
            balance:        (referrer.balance       || 0) + REFERRAL_BONUS,
            totalEarned:    (referrer.totalEarned   || 0) + REFERRAL_BONUS,
            referralsCount: (referrer.referralsCount || 0) + 1,
            updatedAt:      new Date(),
          });
        }
      }

      await createNotification(userId, {
        title: "🎉 Account Activated!",
        body:  "Account activated! Complete the available tasks to start earning.",
        type:  "paymentAlerts",
      });

      console.log(`✅ Webhook: User ${userId} activated`);
    }

    // ── transfer.success: mark withdrawal completed ─────────────────────────
    if (event === "transfer.success") {
      const transferCode = data.transfer_code;
      if (!transferCode) return;

      const snap = await db.collection("payments")
        .where("transferCode", "==", transferCode)
        .limit(1)
        .get();

      if (!snap.empty) {
        await snap.docs[0].ref.update({ status: "completed", updatedAt: new Date() });
        await db.collection("transactions")
          .where("transferCode", "==", transferCode)
          .get()
          .then(txSnap => {
            txSnap.docs.forEach(doc => doc.ref.update({ status: "completed" }));
          });
        console.log(`✅ Webhook: Transfer ${transferCode} completed`);
      }
    }

    // ── transfer.failed: refund user balance ────────────────────────────────
    if (event === "transfer.failed" || event === "transfer.reversed") {
      const transferCode = data.transfer_code;
      if (!transferCode) return;

      const snap = await db.collection("payments")
        .where("transferCode", "==", transferCode)
        .limit(1)
        .get();

      if (!snap.empty) {
        const payment = snap.docs[0].data();
        await snap.docs[0].ref.update({ status: "failed", updatedAt: new Date() });

        // Refund the user
        const userDoc = await db.collection("users").doc(payment.userId).get();
        if (userDoc.exists) {
          await db.collection("users").doc(payment.userId).update({
            balance:   (userDoc.data().balance || 0) + payment.amount,
            updatedAt: new Date(),
          });
          await db.collection("transactions").add({
            userId:      payment.userId,
            type:        "refund",
            description: `Withdrawal refund — transfer failed`,
            amount:      payment.amount,
            status:      "completed",
            createdAt:   new Date(),
          });
          await createNotification(payment.userId, {
            title: "⚠️ Withdrawal Failed",
            body:  `Your withdrawal of $${payment.amount.toFixed(2)} could not be processed. The amount has been refunded to your balance.`,
            type:  "paymentAlerts",
          });
        }
        console.log(`⚠️ Webhook: Transfer ${transferCode} failed — balance refunded`);
      }
    }

  } catch (err) {
    console.error("Webhook error:", err);
  }
};

exports.flutterwaveWebhook = async (req, res) => {
  try {
    const signature = req.headers["verif-hash"];
    if (!signature || signature !== process.env.FLW_WEBHOOK_HASH) {
      return res.status(401).send("Invalid signature");
    }
    res.status(200).json({ received: true });

    const event = req.body;
    const db = getDb();

    console.log("FLW webhook event:", event.event, event.data?.tx_ref, event.data?.status);

    if (event.event === "charge.completed" && event.data?.status === "successful") {
      const { data: verifyRes } = await flw.get(`/transactions/${event.data.id}/verify`);
      if (verifyRes.data?.status === "successful") {
        try {
          await settleFlutterwaveTransaction(db, verifyRes.data);
          console.log("✅ FLW webhook settled charge", event.data.id);
        } catch (e) {
          console.error("Settle error:", e.message);

          // Fallback: look up the user by the tx_ref stored on their doc
          // instead of relying on Flutterwave echoing back `meta`.
          const txRef = verifyRes.data.tx_ref || event.data.tx_ref;
          if (txRef) {
            const actSnap = await db.collection("users").where("pendingActivationRef", "==", txRef).limit(1).get();
            if (!actSnap.empty) {
              await activateUserFromPayment(db, actSnap.docs[0].id);
              console.log("✅ FLW webhook fallback-activated user via tx_ref", txRef);
            } else {
              const reactSnap = await db.collection("users").where("pendingReactivationRef", "==", txRef).limit(1).get();
              if (!reactSnap.empty) {
                await reactivateUserFromPayment(db, reactSnap.docs[0].id);
                console.log("✅ FLW webhook fallback-reactivated user via tx_ref", txRef);
              }
            }
          }
        }
      }
    }

    if (event.event === "transfer.completed") {
      const txRef = event.data?.reference;
      if (!txRef) return;

      const snap = await db.collection("payments").where("transferRef", "==", txRef).limit(1).get();
      if (snap.empty) return;
      const paymentDoc = snap.docs[0];
      const payment = paymentDoc.data();

      if (event.data.status === "SUCCESSFUL") {
        await paymentDoc.ref.update({ status: "completed", updatedAt: new Date() });
        const txSnap = await db.collection("transactions").where("paymentId", "==", paymentDoc.id).limit(1).get();
        txSnap.docs.forEach(d => d.ref.update({ status: "completed" }));

        await createNotification(payment.userId, {
          title: "💸 Withdrawal Processed!",
          body: `Your withdrawal of $${payment.amountAfterFee?.toFixed(2)} (₦${Math.round(payment.amountNGN || 0).toLocaleString()}) to ${payment.bankName} has been sent.`,
          type: "paymentAlerts",
        });
        console.log(`✅ Transfer ${txRef} completed`);
      } else {
        await paymentDoc.ref.update({ status: "failed", updatedAt: new Date() });
        const userDoc = await db.collection("users").doc(payment.userId).get();
        if (userDoc.exists) {
          await db.collection("users").doc(payment.userId).update({
            balance: (userDoc.data().balance || 0) + payment.amount,
            updatedAt: new Date(),
          });
          await db.collection("transactions").add({
            userId: payment.userId, type: "refund",
            description: "Withdrawal refund — transfer failed",
            amount: payment.amount, status: "completed", createdAt: new Date(),
          });
          await createNotification(payment.userId, {
            title: "⚠️ Withdrawal Failed",
            body: `Your withdrawal of $${payment.amount.toFixed(2)} could not be processed. It has been refunded to your balance.`,
            type: "paymentAlerts",
          });
        }
        console.log(`⚠️ Transfer ${txRef} failed — refunded`);
      }
    }
  } catch (err) {
    console.error("Flutterwave webhook error:", err.response?.data || err.message);
  }
};





// ─── REACTIVATION ─────────────────────────────────────────────────────────────
exports.validateReactivationToken = async (req, res) => {
  try {
    const { token, email } = req.query;
    if (!token || !email) {
      return res.status(400).json({ success: false, message: "Missing token or email." });
    }

    const crypto    = require('crypto');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');

    const db = getDb();

    // Token is stored on the user document, not a separate collection
    const snap = await db.collection('users')
      .where('email', '==', email)
      .where('reactivationToken', '==', tokenHash)
      .limit(1)
      .get();

    if (snap.empty) {
      return res.status(404).json({ success: false, message: "Invalid or expired reactivation link." });
    }

    const userDoc = snap.docs[0];
    const user    = userDoc.data();

    // Check expiry
    const expiry = user.reactivationTokenExpiry?.toDate?.()
      || new Date(user.reactivationTokenExpiry);

    if (new Date() > expiry) {
      return res.status(400).json({ success: false, message: "This reactivation link has expired. Please contact support." });
    }

    if (!user.isBanned) {
      return res.status(400).json({ success: false, message: "Your account is not currently suspended." });
    }

    return res.json({
      success: true,
      data: { firstName: user.firstName || 'there', userId: userDoc.id },
    });

  } catch (err) {
    console.error("validateReactivationToken error:", err);
    return res.status(500).json({ success: false, message: "Server error." });
  }
};

exports.createReactivationCheckout = async (req, res) => {
  try {
    const { token, email } = req.body;
    const db = getDb();
    const crypto = require('crypto');

    if (!token || !email) {
      return res.status(400).json({ success: false, message: "Invalid request." });
    }

    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');

    const snap = await db.collection('users')
      .where('email', '==', email.toLowerCase())
      .limit(1).get();

    if (snap.empty) {
      return res.status(404).json({ success: false, message: "Account not found." });
    }

    const userDoc = snap.docs[0];
    const user    = userDoc.data();
    const uid     = userDoc.id;

    if (user.reactivationToken !== tokenHash) {
      return res.status(400).json({ success: false, message: "Invalid or expired link." });
    }
    if (!user.isBanned) {
      return res.status(400).json({ success: false, message: "Account is already active." });
    }

    const tx_ref = `PE-REACT-${uid}-${Date.now()}`;

    const { data } = await flw.post("/payments", {
      tx_ref,
      amount: REACTIVATION_NGN,
      currency: "NGN",
      redirect_url: `${process.env.CLIENT_URL}/payment-success`,
      customer: { email: user.email, name: `${user.firstName || ""} ${user.lastName || ""}`.trim() || user.email },
      customizations: { title: "PromoEarn Reactivation", description: "Account reactivation fee" },
      meta: { userId: uid, purpose: "reactivation", tx_ref },
    });

    if (data.status !== "success") {
      console.error("Flutterwave reactivation init error:", data);
      return res.status(400).json({ success: false, message: data.message || "Failed to initialize payment." });
    }

    await db.collection('users').doc(uid).update({ pendingReactivationRef: tx_ref, updatedAt: new Date() });

    return res.status(200).json({ success: true, url: data.data.link, reference: tx_ref });
  } catch (err) {
    console.error("Create reactivation checkout error:", err.response?.data || err.message);
    return res.status(500).json({ success: false, message: "Failed to create payment." });
  }
};

exports.verifyReactivation = async (req, res) => {
  try {
    const { reference } = req.body;
    const db = getDb();

    const { data: verifyRes } = await flw.get(
      `/transactions/verify_by_reference?tx_ref=${encodeURIComponent(reference)}`
    );
    if (verifyRes.status !== "success" || verifyRes.data.status !== "successful") {
      return res.status(400).json({ success: false, message: "Payment not completed yet." });
    }

    const outcome = await settleFlutterwaveTransaction(db, verifyRes.data);

    return res.status(200).json({
      success: true,
      message: "Account reactivated! 🎉",
      data: outcome,
    });
  } catch (err) {
    console.error("Verify reactivation error:", err.response?.data || err.message);
    return res.status(500).json({ success: false, message: "Failed to verify payment." });
  }
};

// ─── MANUAL ACTIVATION ────────────────────────────────────────────────────────

exports.requestReactivation = async (req, res) => {
  try {
    const { token, email, senderName } = req.body;
    if (!token || !email || !senderName) {
      return res.status(400).json({ success: false, message: "Missing required fields." });
    }

    const crypto    = require('crypto');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');

    const db = getDb();

    const snap = await db.collection('users')
      .where('email', '==', email)
      .where('reactivationToken', '==', tokenHash)
      .limit(1)
      .get();

    if (snap.empty) {
      return res.status(404).json({ success: false, message: "Invalid link." });
    }

    const userDoc = snap.docs[0];
    const user    = userDoc.data();
    const uid     = userDoc.id;

    // Check expiry
    const expiry = user.reactivationTokenExpiry?.toDate?.()
      || new Date(user.reactivationTokenExpiry);
    if (new Date() > expiry) {
      return res.status(400).json({ success: false, message: "This link has expired." });
    }

    // Check for duplicate submission
    const existing = await db.collection('reactivations')
      .where('userId', '==', uid)
      .where('status', '==', 'pending')
      .limit(1)
      .get();

    if (!existing.empty) {
      return res.status(400).json({
        success: false,
        message: "Request already submitted. Please wait for admin review.",
      });
    }

    // Save reactivation request for admin to review
    await db.collection('reactivations').add({
      userId:     uid,
      email,
      firstName:  user.firstName || '',
      lastName:   user.lastName  || '',
      username:   user.username  || '',
      senderName,
      status:     'pending',
      createdAt:  new Date(),
    });
// After saving to 'reactivations' collection, add this:

// Notify admin by email
const resend = new Resend(process.env.RESEND_API_KEY);
await resend.emails.send({
  from:    'PromoEarn <noreply@promoearnapp.com>',
  to:      'contact.promoearn@gmail.com',
  subject: '🔔 New Reactivation Request — PromoEarn Admin',
  html: `
    <div style="font-family:sans-serif;max-width:600px;margin:0 auto;padding:20px">
      <div style="background:#1E40AF;padding:20px;border-radius:12px 12px 0 0;text-align:center">
        <h2 style="color:#fff;margin:0">PromoEarn Admin</h2>
      </div>
      <div style="background:#fff;padding:28px;border:1px solid #E2E8F0;border-top:none;border-radius:0 0 12px 12px">
        <p style="font-size:15px;color:#0F172A">A user has submitted a reactivation request.</p>
        <div style="background:#EFF6FF;border-radius:10px;padding:16px;margin:16px 0;font-size:14px;color:#0F172A;line-height:1.9;">
          <p style="margin:0 0 4px;font-weight:700;">Request Details:</p>
          <p style="margin:0;"><strong>Name:</strong> ${user.firstName || ''} ${user.lastName || ''}</p>
          <p style="margin:0;"><strong>Email:</strong> ${email}</p>
          <p style="margin:0;"><strong>Username:</strong> @${user.username || 'N/A'}</p>
          <p style="margin:0;"><strong>Sender Name (transfer):</strong> ${senderName}</p>
          <p style="margin:0;"><strong>Submitted:</strong> ${new Date().toLocaleString('en-NG', { timeZone: 'Africa/Lagos' })} (WAT)</p>
        </div>
        <div style="text-align:center;margin:24px 0;">
          <a href="https://promoearnapp.com/reactivations.html"
             style="display:inline-block;background:#1E40AF;color:#fff;padding:14px 32px;border-radius:10px;text-decoration:none;font-weight:700;font-size:15px;">
            👉 Review in Admin Panel
          </a>
        </div>
        <p style="font-size:12px;color:#94A3B8;text-align:center;">
          © ${new Date().getFullYear()} PromoEarn Admin System
        </p>
      </div>
    </div>
  `,
}).catch(err => console.error('Admin notification email failed:', err));
// .catch so email failure doesn't break the user's response
    return res.json({
      success: true,
      message: "Request submitted. We'll review and restore your account within 24 hours.",
    });

  } catch (err) {
    console.error("requestReactivation error:", err);
    return res.status(500).json({ success: false, message: "Server error." });
  }
};
// ─── MANUAL ACTIVATION ────────────────────────────────────────────────────────
exports.manualActivation = async (req, res) => {
  try {
    const db  = getDb();
    const uid = req.user.uid;
    const { senderName, amountNGN } = req.body;

    if (!senderName || !senderName.trim()) {
      return res.status(400).json({ success: false, message: "Sender name is required." });
    }

    const userDoc = await db.collection("users").doc(uid).get();
    if (!userDoc.exists) {
      return res.status(404).json({ success: false, message: "User not found." });
    }
    const user = userDoc.data();

    if (user.isActivated) {
      return res.status(400).json({ success: false, message: "Account is already activated." });
    }

    const existing = await db.collection("pendingActivations")
      .where("userId", "==", uid)
      .where("status", "==", "pending")
      .limit(1)
      .get();

    if (!existing.empty) {
      return res.status(400).json({
        success: false,
        message: "You already have a pending activation under review. Please wait for admin approval.",
      });
    }

    await db.collection("pendingActivations").add({
      userId:     uid,
      username:   user.username || "",
      email:      user.email    || "",
      senderName: senderName.trim(),
      amountNGN:  amountNGN || 4500,
      status:     "pending",
      createdAt:  new Date(),
    });

    await db.collection("notifications").add({
      userId:    uid,
      title:     "⏳ Transfer Submitted!",
      body:      "We received your transfer details and will confirm your payment within 24 hours.",
      type:      "paymentAlerts",
      read:      false,
      createdAt: new Date(),
    });

    // Notify admin by email
    resend.emails.send({
      from:    'PromoEarn <noreply@promoearnapp.com>',
      to:      'contact.promoearn@gmail.com',
      subject: '🔔 New Activation Request — PromoEarn Admin',
      html: `
        <div style="font-family:sans-serif;max-width:600px;margin:0 auto;padding:20px">
          <div style="background:#1E40AF;padding:20px;border-radius:12px 12px 0 0;text-align:center">
            <h2 style="color:#fff;margin:0">PromoEarn Admin</h2>
          </div>
          <div style="background:#fff;padding:28px;border:1px solid #E2E8F0;border-top:none;border-radius:0 0 12px 12px">
            <p style="font-size:15px;color:#0F172A">A user has submitted a <strong>manual bank transfer activation</strong>.</p>
            <div style="background:#EFF6FF;border-radius:10px;padding:16px;margin:16px 0;font-size:14px;color:#0F172A;line-height:1.9;">
              <p style="margin:0 0 4px;font-weight:700;">Details:</p>
              <p style="margin:0;"><strong>Username:</strong> @${user.username || 'N/A'}</p>
              <p style="margin:0;"><strong>Email:</strong> ${user.email || 'N/A'}</p>
              <p style="margin:0;"><strong>Sender Name:</strong> ${senderName.trim()}</p>
              <p style="margin:0;"><strong>Amount:</strong> ₦${(amountNGN || 4500).toLocaleString()}</p>
              <p style="margin:0;"><strong>Submitted:</strong> ${new Date().toLocaleString('en-NG', { timeZone: 'Africa/Lagos' })} (WAT)</p>
            </div>
            <div style="text-align:center;margin:24px 0;">
              <a href="https://promo-earn-admin.vercel.app"
                 style="display:inline-block;background:#1E40AF;color:#fff;padding:14px 32px;border-radius:10px;text-decoration:none;font-weight:700;font-size:15px;">
                👉 Review in Admin Panel
              </a>
            </div>
          </div>
        </div>
      `,
    }).catch(err => console.error('Admin activation email failed:', err));

    return res.status(201).json({
      success: true,
      message: "Transfer details submitted! Your account will be activated within 24 hours after we confirm your payment.",
    });

  } catch (err) {
    console.error("Manual activation error:", err);
    return res.status(500).json({ success: false, message: "Server error. Please try again." });
  }
};
// ─── ADMIN: re-check a Flutterwave reference and settle it ────────────────────
exports.reconcilePayment = async (req, res) => {
  try {
    const { reference } = req.body;
    if (!reference) return res.status(400).json({ success: false, message: "reference required." });
    const { data: v } = await flw.get(`/transactions/verify_by_reference?tx_ref=${encodeURIComponent(reference)}`);
    if (v.status !== "success" || v.data?.status !== "successful") {
      return res.status(400).json({ success: false, message: `Flutterwave says: ${v.data?.status || v.message}` });
    }
    const outcome = await settleFlutterwaveTransaction(getDb(), v.data);
    return res.json({ success: true, data: outcome });
  } catch (err) {
    console.error("Reconcile error:", err.response?.data || err.message);
    return res.status(500).json({ success: false, message: err.message });
  }
};
// ─── USER: check (and if paid, settle) my own activation ─────────────────────
exports.checkActivation = async (req, res) => {
  try {
    const db  = getDb();
    const uid = req.user.uid;
    const userRef = db.collection("users").doc(uid);

    let snap = await userRef.get();
    if (!snap.exists) return res.status(404).json({ success: false, message: "User not found." });
    let user = snap.data();

    if (!user.isActivated) {
      const reference = req.body?.reference || user.pendingActivationRef;
      // only allow settling a reference that belongs to this user
      if (reference && uidFromRef(reference, "PE-ACT-") === uid) {
        try {
          const { data: v } = await flw.get(
            `/transactions/verify_by_reference?tx_ref=${encodeURIComponent(reference)}`
          );
          if (v.status === "success" && v.data?.status === "successful") {
            await settleFlutterwaveTransaction(db, v.data);
            snap = await userRef.get();
            user = snap.data();
          }
        } catch (e) {
          console.log("check-activation: not settled yet:", e.response?.data?.message || e.message);
        }
      }
    }

    const { passwordHash, ...safe } = user;
    return res.json({ success: true, data: { isActivated: !!user.isActivated, user: { uid, ...safe } } });
  } catch (err) {
    console.error("checkActivation error:", err);
    return res.status(500).json({ success: false, message: "Server error." });
  }
};
// ─── PUBLIC SHOWCASE: recent completed withdrawals (masked) ───────────────────
exports.getRecentWithdrawals = async (req, res) => {
  try {
    const snap = await getDb().collection("payments")
      .where("status", "==", "completed")
      .limit(50)
      .get();

    const mask = (name = "") => {
      const p = String(name).trim().split(/\s+/).filter(Boolean);
      if (!p.length) return "User";
      const first = p[0].slice(0, 2) + "***";
      return p.length > 1 ? `${first} ${p[p.length - 1][0]}.` : first;
    };

    const items = snap.docs
      .map((d) => {
        const p = d.data();
        const t = (p.approvedAt || p.updatedAt || p.createdAt)?.toDate?.() || new Date();
        return {
          name: mask(p.accountName),
          amount: Number(Number(p.amountAfterFee || p.amount || 0).toFixed(2)),
          bank: p.bankName || "Bank",
          at: t.getTime(),
        };
      })
      .filter((x) => x.amount > 0)
      .sort((a, b) => b.at - a.at)
      .slice(0, 15);

    return res.json({ success: true, data: { items } });
  } catch (err) {
    console.error("recent withdrawals error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};