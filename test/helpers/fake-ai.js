// Cliente falso da Anthropic para os testes do assistente: nenhuma chamada
// real sai da máquina. Usa as classes de erro do próprio SDK.
//
// reply (lido a cada chamada):
//   { text }                    -> resposta normal (stop_reason end_turn)
//   { text, thinking: true }    -> com um bloco de raciocínio antes
//   { refusal: true }           -> stop_reason refusal
//   { maxTokens: true, text }   -> stop_reason max_tokens (text pode faltar)
//   { status: 429|500|529|401|403|400 } -> erro tipado do SDK
//   { network: true }           -> erro de conexão
//   'hang'                      -> não responde até o sinal de tempo abortar
const AnthropicSDK = require('@anthropic-ai/sdk');

const Anthropic = AnthropicSDK.default || AnthropicSDK.Anthropic || AnthropicSDK;

function sdkError(status) {
  const headers = new Headers();
  const body = { type: 'error', error: { type: 'erro_de_teste', message: 'TEXTO-DO-PROVEDOR-NAO-PODE-VAZAR' } };
  if (status === 401) return new Anthropic.AuthenticationError(401, body, 'auth', headers);
  if (status === 403) return new Anthropic.PermissionDeniedError(403, body, 'perm', headers);
  if (status === 400) return new Anthropic.BadRequestError(400, body, 'TEXTO-DO-PROVEDOR-NAO-PODE-VAZAR', headers);
  if (status === 429) return new Anthropic.RateLimitError(429, body, 'rate', headers);
  return new Anthropic.InternalServerError(status, body, 'server', headers);
}

function installFakeAI(assistantRouter, { getReply, sent }) {
  const client = {
    messages: {
      create: async (params, options = {}) => {
        sent.push({ host: 'api.anthropic.com', params, body: JSON.stringify(params) });
        const reply = getReply();
        if (reply === 'hang') {
          return new Promise((_, reject) => {
            const signal = options.signal;
            const fail = () => reject(new Anthropic.APIUserAbortError());
            if (signal && signal.aborted) return fail();
            if (signal) signal.addEventListener('abort', fail, { once: true });
          });
        }
        if (reply && reply.network) throw new Anthropic.APIConnectionError({ message: 'rede' });
        if (reply && reply.status) throw sdkError(reply.status);
        if (reply && reply.refusal) return { stop_reason: 'refusal', content: [] };
        const content = [];
        if (reply && reply.thinking) content.push({ type: 'thinking', thinking: 'RACIOCINIO-INTERNO' });
        if (reply && typeof reply.text === 'string') content.push({ type: 'text', text: reply.text });
        return { stop_reason: reply && reply.maxTokens ? 'max_tokens' : 'end_turn', content };
      }
    }
  };
  assistantRouter.setAiClientForTests(client);
  return () => assistantRouter.setAiClientForTests(null);
}

// Converte o formato antigo dos testes ({ status, raw } com output_text) no
// formato deste cliente falso.
function fromLegacy(reply) {
  if (reply === 'hang' || !reply) return reply;
  if (reply.network) return { network: true };
  if (reply.status && reply.status !== 200) return { status: reply.status };
  if (typeof reply.raw === 'string') {
    try {
      const parsed = JSON.parse(reply.raw);
      return { text: typeof parsed.output_text === 'string' ? parsed.output_text : '' };
    } catch (err) {
      return { text: '' };
    }
  }
  return reply;
}

module.exports = { installFakeAI, fromLegacy, Anthropic };
