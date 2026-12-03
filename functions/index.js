import { createHash, randomUUID } from "node:crypto";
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

function getSubscription(profile) {
  const expiration = profile.expiraEm;
  const expiresAt = expiration && typeof expiration.toDate === "function"
    ? expiration.toDate()
    : expiration instanceof Date ? expiration : null;
  const valid = expiresAt instanceof Date && expiresAt > new Date();
  const isPaid = profile.statusPagamento === "ativo"
    && (profile.statusAssinatura === "ativa" || !profile.statusAssinatura);
  const isTrial = profile.statusPagamento === "teste";
  const planId = isPaid && profile.planoId !== "equipe" ? "pro" : profile.planoId;

  return {
    valid: valid && (isPaid || isTrial),
    isTrial,
    isPaid,
    planId
  };
}

function normalizedPhone(phone) {
  return typeof phone === "string" ? phone.replace(/\D/g, "") : "";
}

function privateCustomerId(ownerUid, phone) {
  return createHash("sha256").update(`${ownerUid}:${phone}`).digest("hex");
}

function assertTeamPlan(profile) {
  const subscription = getSubscription(profile);
  if (!subscription.valid || subscription.planId !== "equipe") {
    throw new HttpsError("failed-precondition", "Este recurso exige o Plano Equipe ativo.");
  }
}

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
      agendamentosTeste: 0,
      profissionaisAtivos: 0,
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

export const criarAgendamentoPublico = onCall(async (request) => {
  const ownerUid = request.data?.barberId;
  const serviceId = request.data?.serviceId;
  const customerName = typeof request.data?.customerName === "string"
    ? request.data.customerName.trim()
    : "";
  const phone = normalizedPhone(request.data?.phone);
  const date = request.data?.date;
  const time = request.data?.time;
  const utcOffsetMinutes = request.data?.utcOffsetMinutes;
  const professionalId = request.data?.professionalId || "owner";

  if (
    typeof ownerUid !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(ownerUid) ||
    typeof serviceId !== "string" ||
    !/^[A-Za-z0-9_-]{1,1500}$/.test(serviceId) ||
    customerName.length < 3 ||
    customerName.length > 100 ||
    phone.length < 10 ||
    phone.length > 13 ||
    typeof date !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    typeof time !== "string" ||
    !/^([01]\d|2[0-3]):[0-5]\d$/.test(time) ||
    !Number.isInteger(utcOffsetMinutes) ||
    utcOffsetMinutes < -840 ||
    utcOffsetMinutes > 840 ||
    typeof professionalId !== "string" ||
    !/^[A-Za-z0-9_-]{1,1500}$/.test(professionalId)
  ) {
    throw new HttpsError("invalid-argument", "Confira os dados do agendamento.");
  }

  const [year, month, day] = date.split("-").map(Number);
  const [hour, minute] = time.split(":").map(Number);
  const appointmentDate = new Date(Date.UTC(year, month - 1, day, hour, minute)
    + utcOffsetMinutes * 60 * 1000);
  const dateStart = new Date(`${date}T00:00:00Z`);
  if (
    Number.isNaN(dateStart.getTime()) ||
    dateStart.toISOString().slice(0, 10) !== date ||
    Number.isNaN(appointmentDate.getTime()) ||
    appointmentDate <= new Date() ||
    appointmentDate > new Date(Date.now() + 366 * 24 * 60 * 60 * 1000)
  ) {
    throw new HttpsError("invalid-argument", "Escolha uma data futura dentro do próximo ano.");
  }

  const profileRef = db.collection("perfis").doc(ownerUid);
  const serviceRef = db.collection("servicos").doc(serviceId);
  const professionalRef = professionalId === "owner"
    ? null
    : db.collection("profissionais").doc(professionalId);
  const blockRef = db.collection("clientesBloqueados")
    .doc(privateCustomerId(ownerUid, phone));
  const customerRef = db.collection("clientes")
    .doc(privateCustomerId(ownerUid, phone));
  const appointmentRef = db.collection("agendamentos").doc();
  const slotRef = db.collection("horariosOcupados")
    .doc(createHash("sha256").update(`${ownerUid}:${date}:${time}:${professionalId}`).digest("hex"));

  const appointmentStatus = await db.runTransaction(async (transaction) => {
    const profileSnap = await transaction.get(profileRef);
    const serviceSnap = await transaction.get(serviceRef);
    const blockSnap = await transaction.get(blockRef);
    const slotSnap = await transaction.get(slotRef);
    const professionalSnap = professionalRef
      ? await transaction.get(professionalRef)
      : null;

    if (!profileSnap.exists || !serviceSnap.exists) {
      throw new HttpsError("not-found", "Negócio ou serviço não encontrado.");
    }

    const profile = profileSnap.data();
    const subscription = getSubscription(profile);
    if (!subscription.valid) {
      throw new HttpsError("failed-precondition", "O período ou plano deste negócio expirou.");
    }
    if (serviceSnap.data().userId !== ownerUid) {
      throw new HttpsError("not-found", "Serviço não encontrado para este negócio.");
    }
    if (subscription.planId !== "equipe" && professionalId !== "owner") {
      throw new HttpsError("failed-precondition", "Seleção de profissionais exige o Plano Equipe.");
    }
    if (professionalId !== "owner" && (
      !professionalSnap?.exists ||
      professionalSnap.data().ownerUid !== ownerUid ||
      professionalSnap.data().active !== true
    )) {
      throw new HttpsError("not-found", "Profissional não encontrado.");
    }
    if (subscription.planId === "equipe" && blockSnap.exists) {
      throw new HttpsError("failed-precondition", "Este telefone não pode fazer novos agendamentos.");
    }
    if (slotSnap.exists) {
      throw new HttpsError("already-exists", "Este horário acabou de ser reservado. Escolha outro.");
    }

    let trialBookings = Number(profile.agendamentosTeste);
    if (subscription.isTrial) {
      if (!Number.isInteger(trialBookings) || trialBookings < 0) {
        const existingBookings = await transaction.get(
          db.collection("agendamentos").where("userId", "==", ownerUid)
        );
        trialBookings = existingBookings.size;
      }
      if (trialBookings >= 15) {
        throw new HttpsError("resource-exhausted", "O teste grátis inclui até 15 agendamentos.");
      }
    }

    const appointmentStatus = subscription.isPaid ? "confirmado" : "pendente";
    const professionalName = professionalSnap
      ? professionalSnap.data().name
      : profile.nomeBarbearia || "Profissional";
    transaction.create(appointmentRef, {
      cliente: customerName,
      fone: phone,
      data: date,
      hora: time,
      utcOffsetMinutes,
      servico: serviceSnap.data().nome,
      preco: Number(serviceSnap.data().preco) || 0,
      status: appointmentStatus,
      externo: true,
      userId: ownerUid,
      profissionalId: professionalId,
      profissionalNome: professionalName,
      criado: FieldValue.serverTimestamp()
    });
    transaction.create(slotRef, {
      appointmentId: appointmentRef.id,
      ownerUid,
      date,
      time,
      professionalId
    });
    transaction.set(customerRef, {
      nome: customerName,
      fone: phone,
      userId: ownerUid,
      origem: "Link Externo",
      dataCadastro: FieldValue.serverTimestamp()
    }, { merge: true });

    if (subscription.isTrial) {
      transaction.update(profileRef, { agendamentosTeste: trialBookings + 1 });
    }
    return appointmentStatus;
  });

  return { appointmentId: appointmentRef.id, status: appointmentStatus };
});

export const adicionarProfissional = onCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Usuário não logado.");
  }

  const name = typeof request.data?.name === "string" ? request.data.name.trim() : "";
  if (name.length < 2 || name.length > 80) {
    throw new HttpsError("invalid-argument", "Informe um nome de 2 a 80 caracteres.");
  }

  const ownerUid = request.auth.uid;
  const profileRef = db.collection("perfis").doc(ownerUid);
  const professionalRef = db.collection("profissionais").doc();
  await db.runTransaction(async (transaction) => {
    const profileSnap = await transaction.get(profileRef);
    if (!profileSnap.exists) {
      throw new HttpsError("not-found", "Perfil não encontrado.");
    }
    assertTeamPlan(profileSnap.data());

    let activeCount = Number(profileSnap.data().profissionaisAtivos);
    if (!Number.isInteger(activeCount) || activeCount < 0) {
      const currentProfessionals = await transaction.get(
        db.collection("profissionais")
          .where("ownerUid", "==", ownerUid)
          .where("active", "==", true)
      );
      activeCount = currentProfessionals.size;
    }
    if (activeCount >= 4) {
      throw new HttpsError(
        "resource-exhausted",
        "O Plano Equipe permite até 5 profissionais no total, incluindo você."
      );
    }

    transaction.create(professionalRef, {
      ownerUid,
      name,
      active: true,
      createdAt: FieldValue.serverTimestamp()
    });
    transaction.update(profileRef, { profissionaisAtivos: activeCount + 1 });
  });

  return { id: professionalRef.id };
});

export const removerProfissional = onCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Usuário não logado.");
  }
  const professionalId = request.data?.professionalId;
  if (typeof professionalId !== "string" || !/^[A-Za-z0-9_-]{1,1500}$/.test(professionalId)) {
    throw new HttpsError("invalid-argument", "Profissional inválido.");
  }

  const ownerUid = request.auth.uid;
  const profileRef = db.collection("perfis").doc(ownerUid);
  const professionalRef = db.collection("profissionais").doc(professionalId);
  await db.runTransaction(async (transaction) => {
    const profileSnap = await transaction.get(profileRef);
    const professionalSnap = await transaction.get(professionalRef);
    if (!profileSnap.exists || !professionalSnap.exists || professionalSnap.data().ownerUid !== ownerUid) {
      throw new HttpsError("not-found", "Profissional não encontrado.");
    }
    assertTeamPlan(profileSnap.data());
    if (professionalSnap.data().active !== true) return;

    const currentCount = Number(profileSnap.data().profissionaisAtivos);
    transaction.update(professionalRef, { active: false });
    transaction.update(profileRef, {
      profissionaisAtivos: Number.isInteger(currentCount) && currentCount > 0
        ? currentCount - 1
        : 0
    });
  });

  return { success: true };
});

export const marcarNaoCompareceu = onCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Usuário não logado.");
  }
  const appointmentId = request.data?.appointmentId;
  if (typeof appointmentId !== "string" || !/^[A-Za-z0-9_-]{1,1500}$/.test(appointmentId)) {
    throw new HttpsError("invalid-argument", "Agendamento inválido.");
  }

  const ownerUid = request.auth.uid;
  const profileRef = db.collection("perfis").doc(ownerUid);
  const appointmentRef = db.collection("agendamentos").doc(appointmentId);
  await db.runTransaction(async (transaction) => {
    const profileSnap = await transaction.get(profileRef);
    const appointmentSnap = await transaction.get(appointmentRef);
    if (!profileSnap.exists || !appointmentSnap.exists || appointmentSnap.data().userId !== ownerUid) {
      throw new HttpsError("not-found", "Agendamento não encontrado.");
    }
    assertTeamPlan(profileSnap.data());

    const appointment = appointmentSnap.data();
    const [year, month, day] = String(appointment.data || "").split("-").map(Number);
    const [hour, minute] = String(appointment.hora || "").split(":").map(Number);
    const appointmentDate = new Date(Date.UTC(year, month - 1, day, hour, minute)
      + (Number(appointment.utcOffsetMinutes) || 0) * 60 * 1000);
    if (
      !Number.isFinite(appointmentDate.getTime()) ||
      appointmentDate > new Date() ||
      !["pendente", "confirmado"].includes(appointment.status)
    ) {
      throw new HttpsError("failed-precondition", "Só é possível marcar uma falta após o horário do atendimento.");
    }

    const phone = normalizedPhone(appointment.fone);
    if (phone.length < 10) {
      throw new HttpsError("failed-precondition", "O agendamento não tem um telefone válido para bloquear.");
    }
    transaction.update(appointmentRef, { status: "nao_compareceu" });
    transaction.set(
      db.collection("clientesBloqueados").doc(privateCustomerId(ownerUid, phone)),
      {
        ownerUid,
        phone,
        customerName: appointment.cliente || "",
        blockedAt: FieldValue.serverTimestamp()
      }
    );
  });

  return { success: true };
});

export const removerAgendamento = onCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Usuário não logado.");
  }
  const appointmentId = request.data?.appointmentId;
  if (typeof appointmentId !== "string" || !/^[A-Za-z0-9_-]{1,1500}$/.test(appointmentId)) {
    throw new HttpsError("invalid-argument", "Agendamento inválido.");
  }

  const ownerUid = request.auth.uid;
  const profileRef = db.collection("perfis").doc(ownerUid);
  const appointmentRef = db.collection("agendamentos").doc(appointmentId);
  await db.runTransaction(async (transaction) => {
    const profileSnap = await transaction.get(profileRef);
    const appointmentSnap = await transaction.get(appointmentRef);
    if (!profileSnap.exists || !appointmentSnap.exists || appointmentSnap.data().userId !== ownerUid) {
      throw new HttpsError("not-found", "Agendamento não encontrado.");
    }
    if (!getSubscription(profileSnap.data()).valid) {
      throw new HttpsError("failed-precondition", "O plano deste negócio expirou.");
    }

    const appointment = appointmentSnap.data();
    const professionalId = appointment.profissionalId || "owner";
    const slotId = createHash("sha256")
      .update(`${ownerUid}:${appointment.data}:${appointment.hora}:${professionalId}`)
      .digest("hex");
    transaction.delete(appointmentRef);
    transaction.delete(db.collection("horariosOcupados").doc(slotId));
  });
  return { success: true };
});

export const definirBloqueioCliente = onCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Usuário não logado.");
  }
  const phone = normalizedPhone(request.data?.phone);
  const customerName = typeof request.data?.customerName === "string"
    ? request.data.customerName.trim().slice(0, 100)
    : "";
  const blocked = request.data?.blocked;
  if (phone.length < 10 || phone.length > 13 || typeof blocked !== "boolean") {
    throw new HttpsError("invalid-argument", "Dados do cliente inválidos.");
  }

  const ownerUid = request.auth.uid;
  const profileRef = db.collection("perfis").doc(ownerUid);
  const blockRef = db.collection("clientesBloqueados")
    .doc(privateCustomerId(ownerUid, phone));
  await db.runTransaction(async (transaction) => {
    const profileSnap = await transaction.get(profileRef);
    if (!profileSnap.exists) {
      throw new HttpsError("not-found", "Perfil não encontrado.");
    }
    assertTeamPlan(profileSnap.data());
    if (blocked) {
      transaction.set(blockRef, {
        ownerUid,
        phone,
        customerName,
        blockedAt: FieldValue.serverTimestamp()
      });
    } else {
      transaction.delete(blockRef);
    }
  });

  return { success: true };
});

export const listarClientesBloqueados = onCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Usuário não logado.");
  }
  const profile = await db.collection("perfis").doc(request.auth.uid).get();
  if (!profile.exists) {
    throw new HttpsError("not-found", "Perfil não encontrado.");
  }
  assertTeamPlan(profile.data());

  const blockedCustomers = await db.collection("clientesBloqueados")
    .where("ownerUid", "==", request.auth.uid)
    .get();
  return {
    customers: blockedCustomers.docs.map((customer) => ({
      name: customer.data().customerName || "Cliente",
      phone: customer.data().phone
    }))
  };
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