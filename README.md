# BarberShopSaas

## Pagamentos e publicação

- O Pix é criado exclusivamente pela Cloud Function `criarPixAssinatura`; os valores oficiais dos planos ficam no backend.
- As regras dos planos são aplicadas no servidor: o teste grátis limita a 15 agendamentos e 7 dias; PRO confirma os agendamentos automaticamente; Equipe habilita até cinco profissionais no total, relatórios por profissional, bloqueio de clientes faltosos e identidade visual personalizada.
- A vitrine mostra logo e cor personalizada somente enquanto o Plano Equipe estiver ativo. Reservas de horários e limites do teste são validados em transação no Firestore para impedir excesso simultâneo ou reserva duplicada.
- O botão de suporte prioritário do Plano Equipe direciona para o WhatsApp oficial `5511930549420`.
- Configure o segredo do Mercado Pago no projeto Firebase antes do deploy:

  ```sh
  firebase functions:secrets:set MP_ACCESS_TOKEN
  firebase deploy --only firestore:rules,functions
  firebase deploy --only hosting
  ```

- Configure no Mercado Pago a URL `https://us-central1-agendafacil-1.cloudfunctions.net/webhookMercadoPago`. O webhook consulta o pagamento na API, valida plano, valor e moeda, e registra cada pagamento uma única vez.
- No deploy, confirme a remoção das antigas funções `hookMercadoPago` e `processarPagamento` quando o Firebase CLI solicitar; o checkout legado foi aposentado.
- A chave de conta de serviço não deve ser versionada. Se já foi enviada ao Git em algum momento, revogue-a no Google Cloud e remova-a também do histórico do repositório.
- Para testes reais, use primeiro credenciais e compradores de teste do Mercado Pago. Não reduza o valor em produção.
