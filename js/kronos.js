import { getApp } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-app.js";
import { getAuth, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-auth.js";
import { getFunctions, httpsCallable } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-functions.js";

const app = getApp();
const auth = getAuth(app);
const functions = getFunctions(app, "us-central1");
const consultarKronos = httpsCallable(functions, "consultarKronos");
document.body.insertAdjacentHTML("beforeend", `
    <button id="kronos-toggle" type="button" aria-label="Abrir Kronos"
        class="hidden fixed bottom-24 right-5 z-[200] w-14 h-14 rounded-full bg-cyan-400 text-black shadow-xl shadow-cyan-500/30 font-black text-xl hover:scale-105 transition">
        K
    </button>
    <section id="kronos-panel" aria-label="Assistente Kronos"
        class="hidden fixed bottom-40 right-4 sm:right-6 z-[200] w-[min(22rem,calc(100vw-2rem))] h-[min(34rem,calc(100vh-12rem))] bg-card border border-border rounded-3xl shadow-2xl overflow-hidden flex flex-col">
        <header class="p-4 border-b border-border flex items-center justify-between">
            <div>
                <h2 class="font-black text-white">Kronos <span class="text-cyan-400">IA</span></h2>
                <p id="kronos-status" class="text-[10px] text-neutral-500 mt-1">O acesso é verificado a cada mensagem.</p>
                <a id="kronos-upgrade" href="/contratacaoAssinatura.html"
                    class="hidden text-[10px] text-cyan-400 underline mt-1">Ver planos</a>
            </div>
            <button id="kronos-close" type="button" aria-label="Fechar Kronos"
                class="text-neutral-400 hover:text-white text-xl px-2">&times;</button>
        </header>
        <div id="kronos-messages" role="log" aria-live="polite"
            class="flex-1 overflow-y-auto p-4 space-y-3 text-sm">
            <p class="max-w-[90%] bg-neutral-800 text-neutral-100 rounded-2xl rounded-tl-sm p-3">
                Olá! Sou o Kronos, assistente do Agenda Fácil. Como posso ajudar?
            </p>
        </div>
        <form id="kronos-form" class="p-3 border-t border-border flex gap-2">
            <input id="kronos-input" type="text" maxlength="2000" autocomplete="off"
                placeholder="Escreva sua mensagem..." aria-label="Mensagem para Kronos"
                class="min-w-0 flex-1 bg-black/40 border border-border rounded-xl px-3 py-2 text-sm text-white outline-none focus:border-cyan-400">
            <button id="kronos-send" type="submit"
                class="bg-cyan-400 text-black font-black rounded-xl px-4 disabled:opacity-40">Enviar</button>
        </form>
    </section>
`);
const toggle = document.getElementById("kronos-toggle");
const panel = document.getElementById("kronos-panel");
const close = document.getElementById("kronos-close");
const form = document.getElementById("kronos-form");
const input = document.getElementById("kronos-input");
const send = document.getElementById("kronos-send");
const messages = document.getElementById("kronos-messages");
const status = document.getElementById("kronos-status");
const upgradeLink = document.getElementById("kronos-upgrade");

let history = [];
let sending = false;
let accessBlocked = false;

function addMessage(text, sender) {
    const message = document.createElement("p");
    message.className = sender === "user"
        ? "max-w-[90%] ml-auto bg-cyan-400 text-black rounded-2xl rounded-tr-sm p-3 whitespace-pre-wrap break-words"
        : "max-w-[90%] bg-neutral-800 text-neutral-100 rounded-2xl rounded-tl-sm p-3 whitespace-pre-wrap break-words";
    message.textContent = text;
    messages.appendChild(message);
    messages.scrollTop = messages.scrollHeight;
}

function updateControls() {
    const disabled = sending || accessBlocked || !auth.currentUser;
    input.disabled = disabled;
    send.disabled = disabled;
}

toggle.addEventListener("click", () => {
    panel.classList.toggle("hidden");
    if (!panel.classList.contains("hidden")) input.focus();
});

close.addEventListener("click", () => panel.classList.add("hidden"));

onAuthStateChanged(auth, (user) => {
    toggle.classList.toggle("hidden", !user);
    if (!user) {
        panel.classList.add("hidden");
        history = [];
        accessBlocked = false;
        updateControls();
    }
});

form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const message = input.value.trim();
    if (!message || sending || accessBlocked || !auth.currentUser) return;

    addMessage(message, "user");
    input.value = "";
    sending = true;
    status.textContent = "Kronos está respondendo...";
    updateControls();

    try {
        const result = await consultarKronos({
            message,
            history: history.slice(-10)
        });
        const reply = result.data.reply;
        addMessage(reply, "assistant");
        history.push({ role: "user", text: message }, { role: "model", text: reply });
        history = history.slice(-10);

        if (result.data.plan === "pro") {
            const remaining = result.data.remainingMessages;
            status.textContent = `${remaining} de ${result.data.monthlyLimit} mensagens restantes neste mês.`;
            if (remaining === 0) {
                accessBlocked = true;
                upgradeLink.classList.remove("hidden");
                addMessage("Você atingiu o limite mensal do PRO. Faça upgrade para o Plano Equipe ou aguarde a renovação do limite.", "assistant");
            }
        } else if (result.data.plan === "equipe") {
            status.textContent = "Uso ilimitado no Plano Equipe.";
        } else {
            status.textContent = "Disponível durante o teste gratuito.";
        }
    } catch (error) {
        if (error.code === "functions/resource-exhausted") {
            status.textContent = "Limite mensal do PRO atingido.";
            accessBlocked = true;
        } else if (error.code === "functions/failed-precondition") {
            status.textContent = "Assinatura necessária.";
            accessBlocked = true;
            upgradeLink.classList.remove("hidden");
        } else {
            status.textContent = "Não foi possível responder agora.";
        }
        addMessage(error.message || "O Kronos está indisponível agora. Tente novamente mais tarde.", "assistant");
    } finally {
        sending = false;
        updateControls();
        if (!accessBlocked) input.focus();
    }
});
