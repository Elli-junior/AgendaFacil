# BarberShopSaas

## Pagamentos e publicação

- O Pix é criado exclusivamente pela Cloud Function `criarPixAssinatura` via checkout transparente da AbacatePay; os valores oficiais dos planos ficam no backend.
- As regras dos planos são aplicadas no servidor: o teste grátis limita a 15 agendamentos e 7 dias; PRO confirma os agendamentos automaticamente; Equipe habilita até cinco profissionais no total, relatórios por profissional, bloqueio de clientes faltosos e identidade visual personalizada.
- A vitrine mostra logo e cor personalizada somente enquanto o Plano Equipe estiver ativo. Reservas de horários e limites do teste são validados em transação no Firestore para impedir excesso simultâneo ou reserva duplicada.
- O botão de suporte prioritário do Plano Equipe direciona para o WhatsApp oficial `5511930549420`.
- Crie uma chave de API AbacatePay v2 com permissão `TRANSPARENT:CREATE` e configure os segredos no projeto Firebase:

  ```sh
  firebase functions:secrets:set ABACATEPAY_API_KEY
  firebase functions:secrets:set ABACATEPAY_WEBHOOK_SECRET
  firebase deploy --only functions
  ```

- Gere um segredo aleatório com pelo menos 32 caracteres usando `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`. Use o mesmo valor ao cadastrar `ABACATEPAY_WEBHOOK_SECRET` no Firebase e ao criar o webhook no dashboard AbacatePay.
- No dashboard AbacatePay, cadastre o endpoint `https://us-central1-agendafacil-1.cloudfunctions.net/webhookAbacatePay` e assine o evento `transparent.completed`.
- O webhook valida o segredo e a assinatura HMAC, confere o plano e o valor da cobrança e registra cada pagamento uma única vez. Eventos de teste não ativam assinaturas reais.
- O Kronos usa a API do Gemini somente por uma Cloud Function autenticada. O teste dá acesso durante os 7 dias, o PRO inclui 100 mensagens por mês (renovadas no primeiro dia do mês) e o Plano Equipe é ilimitado. Configure a chave privada fora do código:

  ```sh
  firebase functions:secrets:set KRONOS_GEMINI_API_KEY
  firebase deploy --only functions
  ```

- Desative o chatbot público antigo no Dify. O ID usado pelo widget antigo era público e não aplicava as regras de assinatura nem os limites do Kronos.
- Publique as telas após configurar o backend: `firebase deploy --only hosting`.
- Para pagamentos reais, use uma chave de produção AbacatePay (`abc_prod_...`) e conclua a verificação da conta. Chaves de teste (`abc_dev_...`) não ativam assinaturas.
- No deploy, confirme a remoção de eventuais funções antigas do Mercado Pago quando o Firebase CLI solicitar; o checkout legado foi aposentado.
- A chave de conta de serviço não deve ser versionada. Se já foi enviada ao Git em algum momento, revogue-a no Google Cloud e remova-a também do histórico do repositório.
- O webhook de produção estende a assinatura por 30 dias, mesmo que o pagamento seja concluído antes da expiração atual.
