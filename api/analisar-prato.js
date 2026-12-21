// Analisar prato por foto — funcao serverless do Vercel (Node, sem dependencias).
// POST /api/analisar-prato
// Corpo: { image: base64 JPEG sem prefixo data:, taco: [nomes dos alimentos da TACO] }
// Responde 200 com { itens: [{ nome, gramas, confianca }] }.
// A chave do Gemini (GEMINI_API_KEY) fica apenas como variavel de ambiente no Vercel.
// NUNCA escreva chaves reais neste arquivo.

const API_KEY_PUBLICA_FIREBASE = 'AIzaSyAKCpv8shyXDYZmkS6-L-gKt73WTNrAH7I';
const MAX_IMAGEM_BASE64 = 5500000;
const MAX_CORPO = 6000000;

function json(res, status, obj) {
  res.status(status).setHeader('Content-Type', 'application/json; charset=utf-8');
  res.json(obj);
}

function lerCorpo(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const partes = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_CORPO) { req.destroy(); reject(new Error('corpo_muito_grande')); return; }
      partes.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(partes).toString('utf8')));
    req.on('error', reject);
  });
}

async function validarToken(idToken, apiKey) {
  const r = await fetch(
    'https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + encodeURIComponent(apiKey),
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken }) }
  );
  if (!r.ok) return null;
  const dados = await r.json().catch(() => null);
  return dados && Array.isArray(dados.users) && dados.users.length > 0 ? dados.users[0] : null;
}

function extrairJson(texto) {
  if (!texto) return null;
  let t = String(texto).trim();
  const cerca = t.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (cerca) t = cerca[1].trim();
  const inicio = t.indexOf('{');
  const fim = t.lastIndexOf('}');
  if (inicio >= 0 && fim > inicio) t = t.slice(inicio, fim + 1);
  try { return JSON.parse(t); } catch (e) { return null; }
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return json(res, 405, { erro: 'metodo_nao_permitido' });
  }
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!token) return json(res, 401, { erro: 'nao_autorizado' });

  const apiKeyFirebase = process.env.FIREBASE_API_KEY || API_KEY_PUBLICA_FIREBASE;
  let usuario = null;
  try { usuario = await validarToken(token, apiKeyFirebase); }
  catch (e) { return json(res, 502, { erro: 'falha_validar_token' }); }
  if (!usuario) return json(res, 401, { erro: 'nao_autorizado' });

  const chaveGemini = process.env.GEMINI_API_KEY;
  if (!chaveGemini) return json(res, 503, { erro: 'nao_configurado' });

  let corpo;
  try { corpo = JSON.parse(await lerCorpo(req)); }
  catch (e) {
    return json(res, e && e.message === 'corpo_muito_grande' ? 413 : 400, { erro: 'corpo_invalido' });
  }
  const imagem = typeof corpo.image === 'string' ? corpo.image.trim() : '';
  if (!imagem) return json(res, 400, { erro: 'imagem_obrigatoria' });
  if (imagem.length > MAX_IMAGEM_BASE64) return json(res, 413, { erro: 'imagem_muito_grande' });
  const taco = Array.isArray(corpo.taco) ? corpo.taco.filter((n) => typeof n === 'string').slice(0, 700) : [];

  const modelo = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
  const prompt =
    'Voce analisa uma foto de refeicao em portugues. Identifique cada alimento visivel e estime a porcao em gramas pela porcao visivel na foto. ' +
    'Responda SOMENTE com JSON, sem nenhum outro texto, no formato exato: {"itens":[{"nome":"...","gramas":123,"confianca":0.9}]}. ' +
    'Regras: o campo "nome" deve ser EXATAMENTE um nome da lista de alimentos TACO enviada abaixo, quando o alimento existir nela; se nao existir, use o nome mais proximo em portugues. ' +
    '"gramas" e um numero inteiro estimado pela porcao visivel. "confianca" e um numero de 0 a 1. Nao calcule calorias nem macros. ' +
    'Se nao houver comida reconhecivel na foto, responda {"itens":[]}.\n\nLista TACO:\n' + taco.join('\n');

  let respostaGemini;
  try {
    respostaGemini = await fetch(
      'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(modelo) + ':generateContent?key=' + encodeURIComponent(chaveGemini),
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [
            { text: prompt },
            { inline_data: { mime_type: 'image/jpeg', data: imagem } }
          ] }]
        })
      }
    );
  } catch (e) { return json(res, 502, { erro: 'falha_gemini' }); }
  if (!respostaGemini.ok) return json(res, 502, { erro: 'falha_gemini' });
  const dadosGemini = await respostaGemini.json().catch(() => null);
  const texto = dadosGemini && dadosGemini.candidates && dadosGemini.candidates[0] && dadosGemini.candidates[0].content && dadosGemini.candidates[0].content.parts
    ? dadosGemini.candidates[0].content.parts.map((p) => p.text || '').join('')
    : '';
  const parsed = extrairJson(texto);
  if (!parsed || !Array.isArray(parsed.itens)) return json(res, 502, { erro: 'resposta_invalida' });
  const itens = parsed.itens
    .filter((it) => it && typeof it.nome === 'string' && it.nome.trim())
    .map((it) => ({
      nome: String(it.nome).trim(),
      gramas: Math.max(1, Math.round(Number(it.gramas) || 0)),
      confianca: Math.min(1, Math.max(0, Number(it.confianca) || 0))
    }))
    .slice(0, 30);
  return json(res, 200, { itens });
};
