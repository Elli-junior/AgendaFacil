import { randomUUID } from "node:crypto";
import { setGlobalOptions } from "firebase-functions";
import { onCall, onRequest, HttpsError } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import { initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import { MercadoPagoConfig, Payment } from "mercadopago";

initializeApp();

setGlobalOptions({ maxInstances: 10, region: "us-central1" });

const db = getFirestore();
const mpAccessToken = defineSecret("MP_ACCESS_TOKEN");
const adminUids = new Set([
  "OCPRLvTdW7c3tJSJyWAy7On7ueE2",
  "Q9iCOeZgGEUVBTr380iliC9wZfm2",
  "ZKrmJDVIRXWSybQtioSgmZhXuGD2",
  "z5h7lcX23HTAbWYciF7xXwr3nAo2"
]);
const plans = {
  pro: { name: "Plano PRO", amount: 20 },
  equipe: { name: "Plano Equipe", amount: 49.9 }
};

async function ensureProfile(user, requestedBusinessName) {
  const profileRef = db.collection("perfis").doc(user.uid);
  return db.runTransaction(async (transaction) => {
    const profile = await transaction.get(profileRef);
    if (profile.exists) {
      return false;
    }

    const businessName = typeof requestedBusinessName === "string"
      ? requestedBusinessName.trim().slice(0, 80)
      : "";
    const expiresAt = new Date();
    expiresAt.setUTCDate(expiresAt.getUTCDate() + 7);
    transaction.create(profileRef, {
      nomeBarbearia: businessName || user.displayName || "Meu Negócio",
      email: user.email || null,
      fotoUrl: user.photoURL || null,
      statusPagamento: "teste",
      statusAssinatura: "teste",
      planoNome: "Teste Grátis",
      planoId: "teste",
      valorPago: 0,
      expiraEm: expiresAt,
      criadoEm: FieldValue.serverTimestamp()
    });
    return true;
  });
}

export const inicializarPerfil = onCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Usuário não logado.");
  }

  const user = await getAuth().getUser(request.auth.uid);
  const created = await ensureProfile(user, request.data?.nomeBarbearia);
  return { created };
});

export const atualizarAssinaturaAdmin = onCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Usuário não logado.");
  }
  if (!adminUids.has(request.auth.uid)) {
    throw new HttpsError("permission-denied", "Ação exclusiva para administradores.");
  }

  const userId = request.data?.uid;
  const status = request.data?.status;
  if (
    typeof userId !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(userId) ||
    !["ativo", "teste"].includes(status)
  ) {
    throw new HttpsError("invalid-argument", "Dados de assinatura inválidos.");
  }

  const profileRef = db.collection("perfis").doc(userId);
  await db.runTransaction(async (transaction) => {
    const profile = await transaction.get(profileRef);
    if (!profile.exists) {
      throw new HttpsError("not-found", "Perfil não encontrado.");
    }

    const data = profile.data();
    const now = new Date();
    if (status === "teste") {
      const expiresAt = new Date(now);
      expiresAt.setUTCDate(expiresAt.getUTCDate() + 7);
      transaction.update(profileRef, {
        statusPagamento: "teste",
        statusAssinatura: "teste",
        planoId: "teste",
        planoNome: "Teste Grátis",
        expiraEm: expiresAt
      });
      return;
    }

    const currentExpiry = data.expiraEm;
    const currentExpiryDate = currentExpiry && typeof currentExpiry.toDate === "function"
      ? currentExpiry.toDate()
      : currentExpiry instanceof Date ? currentExpiry : null;
    const expirationBase = currentExpiryDate && currentExpiryDate > now
      ? currentExpiryDate
      : now;
    const expiresAt = new Date(expirationBase);
    expiresAt.setUTCDate(expiresAt.getUTCDate() + 30);
    const planId = Object.hasOwn(plans, data.planoId) ? data.planoId : "pro";
    transaction.update(profileRef, {
      statusPagamento: "ativo",
      statusAssinatura: "ativa",
      planoId,
      planoNome: plans[planId].name,
      expiraEm: expiresAt
    });
  });

  return { success: true };
});

export const criarPixAssinatura = onRequest({
  cors: [
    "https://agendafacil.buzz",
    "https://www.agendafacil.buzz",
    "https://agendafacil-1.web.app",
    "https://agendafacil-1.firebaseapp.com"
  ],
  secrets: [mpAccessToken]
}, async (req, res) => {
  if (req.method !== "POST") {
    res.set("Allow", "POST").status(405).json({ error: "Método não permitido." });
    return;
  }

  const authorization = req.get("authorization") || "";
  const tokenMatch = authorization.match(/^Bearer\s+(.+)$/i);
  if (!tokenMatch) {
    res.status(401).json({ error: "Autenticação necessária." });
    return;
  }

  let decodedToken;
  try {
    decodedToken = await getAuth().verifyIdToken(tokenMatch[1], true);
  } catch (error) {
    res.status(401).json({ error: "Token de autenticação inválido." });
    return;
  }

  const planId = req.body?.plan;
  const plan = Object.hasOwn(plans, planId) ? plans[planId] : null;
  if (!plan) {
    res.status(400).json({ error: "Plano inválido." });
    return;
  }

  try {
    const user = await getAuth().getUser(decodedToken.uid);
    if (!user.email) {
      res.status(422).json({ error: "Sua conta precisa ter um e-mail para gerar o Pix." });
      return;
    }
    await ensureProfile(user);
    const profile = await db.collection("perfis").doc(user.uid).get();
    const profileData = profile.data();
    const currentExpiry = profileData.expiraEm;
    const currentExpiryDate = currentExpiry && typeof currentExpiry.toDate === "function"
      ? currentExpiry.toDate()
      : currentExpiry instanceof Date ? currentExpiry : null;
    const hasActivePlan = profileData.statusPagamento === "ativo"
      && profileData.statusAssinatura === "ativa"
      && currentExpiryDate
      && currentExpiryDate > new Date();
    if (hasActivePlan && profileData.planoId === planId) {
      res.status(409).json({ error: "Este plano já está ativo na sua conta." });
      return;
    }

    const projectId = process.env.GCLOUD_PROJECT || process.env.GCP_PROJECT;
    if (!projectId) {
      throw new Error("Firebase project ID is unavailable.");
    }

    const payment = new Payment(new MercadoPagoConfig({
      accessToken: mpAccessToken.value()
    }));
    const result = await payment.create({
      body: {
        transaction_amount: plan.amount,
        description: `${plan.name} - Agenda Fácil`,
        payment_method_id: "pix",
        payer: { email: user.email },
        external_reference: user.uid,
        metadata: { plan_id: planId, user_id: user.uid },
        notification_url: `https://us-central1-${projectId}.cloudfunctions.net/webhookMercadoPago`
      },
      requestOptions: { idempotencyKey: randomUUID() }
    });

    const transactionData = result.point_of_interaction?.transaction_data;
    if (
      result.status !== "pending" ||
      !transactionData?.qr_code_base64 ||
      !transactionData.qr_code
    ) {
      throw new Error("Mercado Pago did not return Pix payment data.");
    }

    res.status(200).json({
      paymentId: result.id,
      qrCodeBase64: transactionData.qr_code_base64,
      pixCopiaCola: transactionData.qr_code,
      planName: plan.name,
      amount: plan.amount
    });
  } catch (error) {
    console.error("Failed to create Mercado Pago Pix payment.", error);
    res.status(502).json({ error: "Não foi possível gerar o Pix. Tente novamente." });
  }
});

export const webhookMercadoPago = onRequest({ secrets: [mpAccessToken] }, async (req, res) => {
  if (req.method !== "POST") {
    res.set("Allow", "POST").status(405).send("Method not allowed.");
    return;
  }

  const paymentId = String(req.body?.data?.id || req.query["data.id"] || "");
  const eventType = req.body?.type || req.query.type;
  if (eventType !== "payment" || !/^\d+$/.test(paymentId)) {
    res.status(400).send("Invalid payment notification.");
    return;
  }

  try {
    const payment = new Payment(new MercadoPagoConfig({
      accessToken: mpAccessToken.value()
    }));
    const result = await payment.get({ id: paymentId });
    if (result.status !== "approved") {
      res.status(200).send("Payment is not approved.");
      return;
    }

    const userId = result.external_reference;
    const planId = result.metadata?.plan_id;
    const plan = Object.hasOwn(plans, planId) ? plans[planId] : null;
    const amountInCents = Math.round(Number(result.transaction_amount) * 100);
    if (
      !userId ||
      !plan ||
      result.payment_method_id !== "pix" ||
      result.currency_id !== "BRL" ||
      amountInCents !== Math.round(plan.amount * 100)
    ) {
      res.status(400).send("Payment details do not match an active plan.");
      return;
    }

    const profileRef = db.collection("perfis").doc(userId);
    const processedPaymentRef = db.collection("pagamentosProcessados").doc(paymentId);
    const applied = await db.runTransaction(async (transaction) => {
      const processedPayment = await transaction.get(processedPaymentRef);
      if (processedPayment.exists) {
        return false;
      }

      const profile = await transaction.get(profileRef);
      if (!profile.exists) {
        throw new Error("Payment owner profile does not exist.");
      }

      const currentExpiry = profile.data().expiraEm;
      const currentExpiryDate = currentExpiry && typeof currentExpiry.toDate === "function"
        ? currentExpiry.toDate()
        : currentExpiry instanceof Date ? currentExpiry : null;
      const expirationBase = currentExpiryDate && currentExpiryDate > new Date()
        ? currentExpiryDate
        : new Date();
      const expiresAt = new Date(expirationBase);
      expiresAt.setUTCDate(expiresAt.getUTCDate() + 30);

      transaction.update(profileRef, {
        statusPagamento: "ativo",
        statusAssinatura: "ativa",
        planoId: planId,
        planoNome: plan.name,
        valorPago: plan.amount,
        expiraEm: expiresAt,
        ultimoPagamentoId: paymentId,
        ultimoPagamento: FieldValue.serverTimestamp()
      });
      transaction.create(processedPaymentRef, {
        userId,
        planId,
        processedAt: FieldValue.serverTimestamp()
      });
      return true;
    });

    res.status(200).send(applied ? "Payment processed." : "Payment already processed.");
  } catch (error) {
    console.error("Failed to process Mercado Pago notification.", error);
    res.status(500).send("Payment notification processing failed.");
  }
});