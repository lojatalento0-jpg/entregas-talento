/* Talento · Entregas — app do motorista (piloto).
   Funciona sem internet: a lista do dia e as marcações ficam no celular (IndexedDB)
   e sobem para a loja quando houver sinal. Sem config.js preenchido, roda em modo demonstração. */
'use strict';
(function () {
  const CFG = window.TALENTO_CFG || {};
  const DEMO = !CFG.supabaseUrl || !CFG.anonKey;
  const LOJA_TEL = CFG.grupoLoja || '';
  const MOTIVOS_COM_DATA = ['Cliente pediu para outro dia', 'Entrega não é para hoje (data errada)']; // 09/12: o motorista informa a data certa
  const MOTIVOS = ['Cliente não estava', 'Endereço não encontrado', 'Cliente pediu para outro dia', 'Entrega não é para hoje (data errada)', 'Material errado ou faltando', 'Sem acesso para o caminhão'];
  const PAY = { pago: 'Pago no balcão', receber: 'Receber na entrega', crediario: 'Crediário', conferir: 'Conferir pagamento na notinha' };
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
  const hoje = () => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
  const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));

  /* ---------- armazenamento local (IndexedDB) ---------- */
  let dbp = null;
  function db() {
    if (dbp) return dbp;
    dbp = new Promise((ok, err) => {
      const r = indexedDB.open('talento-entregas', 1);
      r.onupgradeneeded = () => { const d = r.result; d.createObjectStore('kv'); d.createObjectStore('fila', { keyPath: 'id' }); d.createObjectStore('fotos'); };
      r.onsuccess = () => ok(r.result); r.onerror = () => err(r.error);
    });
    return dbp;
  }
  async function tx(store, mode, fn) {
    const d = await db();
    return new Promise((ok, err) => { const t = d.transaction(store, mode); const s = t.objectStore(store); const r = fn(s); t.oncomplete = () => ok(r && r.result); t.onerror = t.onabort = () => err(t.error); }); // full storage only aborts: without it the button waits forever
  }
  const kvGet = (k) => tx('kv', 'readonly', (s) => s.get(k));
  const kvSet = (k, v) => tx('kv', 'readwrite', (s) => s.put(v, k));
  const filaAll = () => tx('fila', 'readonly', (s) => s.getAll());
  const filaPut = (e) => tx('fila', 'readwrite', (s) => s.put(e));
  const filaDel = (id) => tx('fila', 'readwrite', (s) => s.delete(id));
  const fotoGet = (k) => tx('fotos', 'readonly', (s) => s.get(k));
  const fotoSet = (k, b) => tx('fotos', 'readwrite', (s) => s.put(b, k));

  /* ---------- estado ---------- */
  let S = { data: hoje(), lista: null, pautaAtualizadaEm: null, pautaConferidaEm: null, resumoPauta: '', est: { done: {}, falha: {}, nota: {}, forma: {}, avisou: {} }, marcas: {}, conflito: {}, ui: { failOpen: {}, block: {}, bairro: null, soPendentes: false, detalhes: {} }, fila: 0, sess: null, fotoUrl: {} };
  const estKey = () => 'estado-' + S.data;
  async function salvarEstado() { await kvSet(estKey(), S.est); }

  /* ---------- servidor (Supabase via REST, sem bibliotecas) ---------- */
  // Botão "Enviar este erro ao painel" (index.html). Só o texto técnico do erro vai; nada de cliente.
  window.enviarErroAoPainel = async (texto) => {
    let t = null, b = null; try { t = tela; b = toque; } catch (e) { /* erro antes do rastreio nascer */ }
    await api('/rest/v1/rpc/send_delivery_report', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ p_kind: 'error', p_description: String(texto).slice(0, 300), p_impact: 'blocked', p_tela: t, p_botao: b }) });
  };
  // a hung request must end: without this one stuck answer holds the queue and the button
  const limite = (ms) => { const c = new AbortController(); setTimeout(() => c.abort(), ms); return c.signal; };
  async function api(path, opt) {
    opt = opt || {};
    const h = Object.assign({ apikey: CFG.anonKey, Authorization: 'Bearer ' + (S.sess ? S.sess.access_token : CFG.anonKey) }, opt.headers || {});
    const r = await fetch(CFG.supabaseUrl + path, Object.assign({}, opt, { headers: h, signal: opt.signal || limite(opt.body instanceof Blob ? 60000 : 15000) }));
    if (r.status === 401 && S.sess && !opt._retry) { await renovar(); return api(path, Object.assign({}, opt, { _retry: true })); }
    if (!r.ok) throw new Error(r.status + ' ' + (await r.text()).slice(0, 200));
    return r;
  }
  const RECUSA = new Set([400, 401, 403]); // anything else (429, 5xx) is a passing failure: the session stays
  async function entrar(email, senha) {
    const r = await fetch(CFG.supabaseUrl + '/auth/v1/token?grant_type=password', { method: 'POST', signal: limite(15000), headers: { apikey: CFG.anonKey, 'Content-Type': 'application/json' }, body: JSON.stringify({ email: email, password: senha }) });
    if (!r.ok) throw new Error(RECUSA.has(r.status) ? 'Login não aceito' : 'Login indisponível ' + r.status);
    S.sess = await r.json(); await kvSet('sessao', S.sess);
  }
  async function renovar() {
    const r = await fetch(CFG.supabaseUrl + '/auth/v1/token?grant_type=refresh_token', { method: 'POST', signal: limite(15000), headers: { apikey: CFG.anonKey, 'Content-Type': 'application/json' }, body: JSON.stringify({ refresh_token: S.sess.refresh_token }) });
    if (!r.ok) throw new Error(RECUSA.has(r.status) ? 'Sessão expirada' : 'Login indisponível ' + r.status);
    S.sess = await r.json(); await kvSet('sessao', S.sess);
  }
  async function baixarLista() {
    if (DEMO) { const r = await fetch('demo.json'); return r.json(); }
    const r = await api('/rest/v1/listas?data=eq.' + S.data + '&select=conteudo,atualizado_em&order=atualizado_em.desc&limit=1');
    const j = await r.json();
    return j.length ? j[0] : null;
  }

  const TIPOS_STATUS = new Set(['entregue', 'entrega_desfeita', 'nao_entregue', 'falha_desfeita']);
  // v46: "Eu sei onde é a entrega". Kept apart from the delivery marks: it only decides whether a held stop is in the route.
  const TIPOS_LOCAL = new Set(['local_conhecido', 'local_conhecido_desfeito']);
  function aplicarEvento(marcas, e) {
    const dados = e.dados || e;
    const parada = dados.parada;
    if (!TIPOS_STATUS.has(e.tipo) || !parada) return;
    const nova = dados.nova_data || '';
    const motivo = (dados.motivo || '') + (/^\d{4}-\d{2}-\d{2}$/.test(nova) ? ' · para ' + nova.slice(8) + '/' + nova.slice(5, 7) : '');
    marcas[parada] = { tipo: e.tipo, motivo, motorista_id: e.motorista_id || '' };
  }
  async function buscarMarcacoes(data = S.data, sabe = {}, signal) {
    const marcas = {};
    for (let inicio = 0; ; inicio += 500) {
      const url = '/rest/v1/marcacoes_equipe?data=eq.' + data + '&select=evento_id,tipo,parada,motivo,nova_data,motorista_id&order=evento_id.asc&limit=500&offset=' + inicio;
      const eventos = await (await api(url, { signal })).json();
      eventos.forEach(e => { if (TIPOS_LOCAL.has(e.tipo)) sabe[e.parada] = { tipo: e.tipo, motorista_id: e.motorista_id }; else aplicarEvento(marcas, e); });
      if (eventos.length < 500) break;
    }
    return marcas;
  }
  async function atualizarMarcacoes(signal) {
    if (DEMO || !S.sess || !navigator.onLine) return 'offline';
    const sabe = {}, marcas = await buscarMarcacoes(S.data, sabe, signal);
    const pendentes = (await filaAll()).filter(e => e.data === S.data).sort((a, b) => a.ts.localeCompare(b.ts));
    if (signal?.aborted) throw new Error('demorou'); // the tap already went on without this answer
    // v41: the server only returns marks of stops in today's route. A held stop gets none back: keep what this phone already knows.
    for (const [id, m] of Object.entries(S.est.outros || {})) if (!marcas[id] && m.motorista_id !== S.sess.user.id) marcas[id] = m;
    S.est.outros = Object.fromEntries(Object.entries(marcas).filter(([, m]) => ['entregue', 'nao_entregue'].includes(m.tipo) && m.motorista_id !== S.sess.user.id));
    S.est.sabe = Object.assign({}, S.est.sabe, sabe);
    pendentes.forEach(e => { if (TIPOS_LOCAL.has(e.tipo)) S.est.sabe[e.dados.parada] = { tipo: e.tipo, motorista_id: S.sess.user.id }; });
    const antes = { done: S.est.done, falha: S.est.falha };
    S.marcas = marcas;
    S.conflito = {};
    S.est.done = {}; S.est.falha = {};
    for (const c of ['done', 'falha']) for (const id of Object.keys(antes[c])) if (!marcas[id] && antes[c][id]) S.est[c][id] = antes[c][id];
    for (const [id, marca] of Object.entries(marcas)) {
      if (marca.tipo === 'entregue') S.est.done[id] = true;
      if (marca.tipo === 'nao_entregue') S.est.falha[id] = marca.motivo;
    }
    pendentes.forEach(e => {
      const id = e.dados && e.dados.parada;
      if (!id || !TIPOS_STATUS.has(e.tipo)) return;
      const atual = marcas[id];
      if (atual && ['entregue', 'nao_entregue'].includes(atual.tipo) && atual.motorista_id !== S.sess.user.id) {
        S.conflito[id] = true;
        return;
      }
      if (e.tipo === 'entregue') { S.est.done[id] = true; delete S.est.falha[id]; }
      if (e.tipo === 'nao_entregue') {
        const nova = e.dados.nova_data || '';
        S.est.falha[id] = (e.dados.motivo || '') + (/^\d{4}-\d{2}-\d{2}$/.test(nova) ? ' · para ' + nova.slice(8) + '/' + nova.slice(5, 7) : '');
        delete S.est.done[id];
      }
      if (e.tipo === 'entrega_desfeita') delete S.est.done[id];
      if (e.tipo === 'falha_desfeita') delete S.est.falha[id];
    });
    await salvarEstado(); render();
    return 'ok';
  }

  /* ---------- fila de envio ---------- */
  async function registrar(tipo, dados, fotoKey) {
    const e = { id: uid(), tipo: tipo, data: S.data, ts: new Date().toISOString(), dados: dados, foto: fotoKey || null };
    await filaPut(e); await contarFila(); sincronizar();
  }
  async function contarFila() {
    const itens = await filaAll();
    S.fila = itens.filter((e) => !e.conflito).length;
    S.retidas = new Set(itens.filter((e) => e.conflito).map((e) => e.data + e.dados.parada)).size; // kept on the phone, never sent over another driver's mark
    pintarSinal();
  }
  let sincronizando = false;
  async function sincronizar() {
    if (DEMO || sincronizando || !navigator.onLine || !S.sess) return pintarSinal();
    sincronizando = true; pintarSinal();
    let refreshMarks = false;
    try {
      const itens = (await filaAll()).sort((a, b) => a.ts < b.ts ? -1 : 1);
      const marcasPorData = {};
      for (const e of itens) {
        if (TIPOS_STATUS.has(e.tipo) && !marcasPorData[e.data]) marcasPorData[e.data] = Object.assign({}, (e.data === S.data ? S.est : (await kvGet('estado-' + e.data)) || {}).outros, await buscarMarcacoes(e.data)); // outros: marks the server hides while a stop is held
        const marcas = marcasPorData[e.data] || {};
        const parada = e.dados && e.dados.parada;
        const atual = parada && marcas[parada];
        if (TIPOS_STATUS.has(e.tipo) && atual && ['entregue', 'nao_entregue'].includes(atual.tipo) && atual.motorista_id !== S.sess.user.id) {
          if (!e.conflito) await filaPut(Object.assign({}, e, { conflito: true }));
          if (e.data === S.data) { S.conflito[parada] = true; refreshMarks = true; }
          continue;
        }
        let foto_path = null;
        if (e.foto) {
          const blob = await fotoGet(e.foto);
          if (blob) {
            foto_path = e.data + '/' + S.sess.user.id + '/' + e.id + '.jpg';
            await api('/storage/v1/object/notinhas/' + foto_path, { method: 'POST', headers: { 'Content-Type': 'image/jpeg', 'x-upsert': 'true' }, body: blob });
          }
        }
        await api('/rest/v1/eventos?on_conflict=client_id', { method: 'POST', headers: { 'Content-Type': 'application/json', Prefer: 'resolution=ignore-duplicates,return=minimal' }, body: JSON.stringify({ client_id: e.id, data: e.data, tipo: e.tipo, dados: e.dados, foto_path: foto_path, criado_no_celular: e.ts }) });
        await filaDel(e.id);
        if (TIPOS_STATUS.has(e.tipo)) {
          aplicarEvento(marcas, { tipo: e.tipo, dados: e.dados, motorista_id: S.sess.user.id });
          if (e.data === S.data) refreshMarks = true;
        }
        if (TIPOS_LOCAL.has(e.tipo) && e.data === S.data) refreshMarks = true;
      }
    } catch (err) { console.warn('sync', err); }
    sincronizando = false; await contarFila();
    if (refreshMarks && S.lista && navigator.onLine) {
      try { await atualizarMarcacoes(); } catch (err) { console.warn('marcacoes', err); }
    }
  }
  window.addEventListener('online', sincronizar);
  setInterval(sincronizar, 60000);

  /* ---------- fotos: reduz antes de guardar (economiza dados) ---------- */
  function reduzir(file) {
    return new Promise((ok) => {
      const img = new Image(); const url = URL.createObjectURL(file);
      img.onload = () => {
        const m = 1280, k = Math.min(1, m / Math.max(img.width, img.height));
        const c = document.createElement('canvas'); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height); URL.revokeObjectURL(url);
        c.toBlob((b) => ok(b || file), 'image/jpeg', 0.7);
      };
      img.onerror = () => { URL.revokeObjectURL(url); ok(file); };
      img.src = url;
    });
  }

  /* ---------- telas ---------- */
  function pintarPauta() {
    const el = $('estadoPauta'); if (!el) return;
    $('resumoPauta').textContent = S.lista && S.resumoPauta ? 'Última mudança na pauta: ' + S.resumoPauta : '';
    if (!S.lista) { el.textContent = 'Nenhuma pauta recebida para hoje.'; return; }
    const hora = (valor) => valor ? new Date(valor).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : 'horário indisponível';
    el.textContent = 'Pauta da loja: ' + hora(S.pautaAtualizadaEm) + '. Última conferência neste celular: ' + hora(S.pautaConferidaEm) + (navigator.onLine ? '.' : '. Sem internet: pode haver alterações na loja.');
  }
  function pintarSinal() {
    const el = $('sinal'); if (!el) return;
    pintarPauta();
    if (DEMO) { el.className = 'sinal'; el.textContent = 'Modo demonstração: nada é enviado para a loja.'; return; }
    const retidas = !S.retidas ? '' : S.retidas === 1 ? ' 1 marcação não enviada: outro motorista já tinha marcado.' : ' ' + S.retidas + ' marcações não enviadas: outro motorista já tinha marcado.';
    if (!navigator.onLine) { el.className = 'sinal off'; el.textContent = 'Sem internet. ' + (S.fila ? S.fila + ' registro(s) salvo(s) no celular, aguardando envio.' : 'Nenhum registro aguardando envio.') + retidas; pintarPauta(); return; }
    if (S.fila) { el.className = 'sinal'; el.innerHTML = (sincronizando ? 'Enviando ' : 'Esperando envio: ') + S.fila + ' registro(s). <button type="button" id="enviarJa">Enviar agora</button>' + retidas; const b = $('enviarJa'); if (b) b.onclick = sincronizar; return; }
    if (retidas) { el.className = 'sinal'; el.textContent = retidas.trim(); return; }
    el.className = 'sinal ok'; el.textContent = 'Nenhum registro aguardando envio para a loja.'; pintarPauta();
  }
  const waLink = (d, txt) => 'https://wa.me/' + (d ? '55' + d : '') + (txt ? '?text=' + encodeURIComponent(txt) : '');

  function localParada(s) {
    const cidade = String(s.cidade ?? '').trim(), bairro = String(s.bairro ?? '').trim();
    return { cidade, bairro, chave: JSON.stringify([cidade, bairro]) };
  }

  function filtros(locais, stops) {
    const grupos = new Map();
    const cidades = new Set();
    locais.forEach(({ chave, cidade, bairro }) => {
      if (cidade) cidades.add(cidade);
      if (!grupos.has(chave)) grupos.set(chave, { cidade, bairro, total: 0 });
      grupos.get(chave).total++;
    });
    if (grupos.size < 2 || !grupos.has(S.ui.bairro)) S.ui.bairro = null;
    const faltam = stops.filter((s, i) => (S.ui.bairro === null || S.ui.bairro === locais[i].chave) && !S.est.done[s.id] && !S.est.falha[s.id]).length;
    const pendentes = '<button type="button" class="filtro-pendentes" data-a="pendentes" aria-pressed="' + S.ui.soPendentes + '">Faltam entregar ' + faltam + '</button>';
    if (grupos.size < 2) return pendentes;
    const botao = (chave, texto) => '<button type="button" data-a="bairro" data-bairro="' +
      esc(chave ?? '') + '" aria-pressed="' + (chave === S.ui.bairro) + '">' + esc(texto) + '</button>';
    let h = '<div class="filtro-bairros" role="group" aria-label="Filtrar paradas">' + pendentes + botao(null, 'Todos');
    for (const [chave, { cidade, bairro, total }] of grupos) {
      const nome = bairro && cidade && cidades.size > 1 ? bairro + ' · ' + cidade : bairro || cidade || 'Sem bairro';
      h += botao(chave, nome + ' ' + total);
    }
    return h + '</div>';
  }

  // v41: a stop the store moved to waits. Its data stays in S.est.guardadas; it stays in the route only if the driver already registered something on it.
  // another driver's mark does not count: the store never holds a marked stop, so on a held one that mark was undone
  const registros = (s) => ((S.est.outros || {})[s.id] ? [] : [S.est.done[s.id], S.est.falha[s.id]]).concat(...s.pedidos.map((p, j) => [S.est.nota[s.id + '-' + j], S.est.forma[s.id + '-' + j]])).filter(Boolean).length;
  const foraDaRota = (id) => !((S.lista && S.lista.stops) || []).some((s) => s.id === id);
  const sabe = (id, tipo) => (S.est.sabe || {})[id]?.tipo === tipo;
  const temParada = (w) => Boolean(w.segurada && w.parada && w.parada.id === w.id); // no `parada` = the customer named another place: nothing to release
  const liberada = (id) => sabe(id, 'local_conhecido') && ((S.lista && S.lista.waits) || []).some((w) => w.id === id && temParada(w));
  const intocada = (s) => !S.est.done[s.id] && !S.est.falha[s.id] && !registros(s) && !S.conflito[s.id];
  const seguraDeNovo = (s) => s.local_conhecido === true && sabe(s.id, 'local_conhecido_desfeito') && intocada(s); // release undone; the store's list still has it
  function paradas() {
    const g = S.est.guardadas || {};
    return (S.lista.stops || []).filter((s) => !seguraDeNovo(s)).concat((S.lista.waits || []).map((w) => liberada(w.id) ? w.parada : g[w.id]).filter((s) => s && foraDaRota(s.id) && (liberada(s.id) || registros(s) || S.conflito[s.id])));
  }
  async function guardarParadas(nova) {
    const seg = new Set((nova.waits || []).map((w) => w.id));
    const naTela = !S.lista ? [] : (S.lista.stops || []).concat((S.lista.waits || []).filter((w) => liberada(w.id)).map((w) => w.parada));
    for (const s of naTela) if (seg.has(s.id)) (S.est.guardadas ||= {})[s.id] = s;
    await salvarEstado();
  }

  function render() {
    pintarSinal();
    if (S.ui.amanha) { pintarAmanha(); return; }
    const L = S.lista;
    if (!L) { S.ui.bairro = null; $('main').innerHTML = '<p class="vazio">' + (S.busca === 'ok' ? 'Ainda não há lista para hoje. Abra o app no Wi-Fi da loja depois que a pauta for carregada.' : S.busca === 'falhou' || !navigator.onLine ? 'Não consegui buscar a lista de hoje. Quando tiver sinal, toque em Atualizar.' : 'Procurando a lista de hoje…') + '</p>'; return; }
    const stops = paradas(), naRota = new Set(stops.map((s) => s.id));
    const espera = (L.waits || []).filter((w) => !(naRota.has(w.id) && foraDaRota(w.id)));
    const deNovo = (L.stops || []).filter(seguraDeNovo).map((s) => ({ id: s.id, nome: s.nome, num: s.pedidos.map((p) => p.num).join(', '), data: String(s.pedidos[0]?.data || '').replace(/^\d{4}-(\d{2})-(\d{2})$/, '$2/$1'), resumo: [s.prazo, s.bairro, s.cidade].filter(Boolean).join(' · '), segurada: true, parada: s }));
    const seguradas = espera.filter((w) => w.segurada).concat(deNovo), aguardando = espera.filter((w) => !w.segurada);
    const feitos = stops.filter((s) => S.est.done[s.id]).length;
    $('contador').textContent = feitos + '/' + stops.length;
    $('barra').style.width = (stops.length ? Math.round(feitos / stops.length * 100) : 0) + '%';
    let cred = 0, rec = 0; stops.forEach((s) => s.pedidos.forEach((p) => { if (requerAssinatura(s, p)) cred++; if (p.pay === 'receber') rec++; }));
    $('chips').innerHTML = [[cred, 'crediário p/ assinar'], [rec, 'a receber'], [aguardando.filter((w) => !S.est.avisou[w.id]).length, 'aguardando cliente']].filter(([n]) => n).map(([n, t]) => '<span><b>' + n + '</b> ' + t + '</span>').join('') +
      (seguradas.length ? '<button type="button" class="seg"><b>' + seguradas.length + '</b> ' + (seguradas.length === 1 ? 'segurada' : 'seguradas') + ': não carregar</button>' : '');
    const locais = stops.map(localParada);
    let h = filtros(locais, stops);
    let visiveis = 0;
    stops.forEach((s, i) => {
      const local = locais[i];
      if (S.ui.bairro !== null && S.ui.bairro !== local.chave) return;
      if (S.ui.soPendentes && (S.est.done[s.id] || S.est.falha[s.id])) return;
      h += cardParada(s, i, local.bairro);
      visiveis++;
    });
    if (S.ui.soPendentes && !visiveis) h += '<p class="vazio">Nenhuma entrega pendente neste filtro.</p>';
    if (seguradas.length) h += '<h2 class="sec" id="seguradas">Seguradas: não carregar</h2>' + seguradas.map((w) => '<div class="espera segurada"><strong>' + esc(w.obs || 'SEGURADA: não carregar.') + '</strong><b>' + esc(w.nome) + '</b><span>Pedido ' + esc(w.num) + ' · ' + esc(w.data) + '</span><span>' + esc(w.resumo) + '</span>' + botaoSei(w) + '</div>').join('');
    if (aguardando.length) h += '<h2 class="sec">Aguardando o cliente avisar</h2>' + aguardando.map((w) => '<div class="espera"><b>' + esc(w.nome) + '</b><span>Pedido ' + esc(w.num) + ' · ' + esc(w.data) + '</span><span>' + esc(w.resumo) + '</span><span>Obs.: ' + esc(w.obs) + '</span><button type="button" data-a="avisou" data-id="' + esc(w.id) + '">' + (S.est.avisou[w.id] ? 'Cliente avisou: entra na próxima pauta' : 'Cliente avisou que pode levar') + '</button></div>').join('');
    h += fechamento();
    $('main').innerHTML = h;
  }

function assinaturaNaObservacao(texto) {
  const normal = String(texto || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();
  return normal.split(/[.;\n]/).some(trecho => {
    if (/\b(?:JA ASSINOU|JA ASSINAD[AO]|ASSINOU NA LOJA|NAO\b[^.;\n]*\bASSIN(?:AR|ARA|A)|(?:VAI ASSINAR|ASSINARA|ASSINA) NA LOJA)\b/.test(trecho)) return false;
    return /\b(?:CLIENTE (?:VAI ASSINAR|ASSINARA|ASSINA NA ENTREGA)|ASSINAR NA ENTREGA|COLHER ASSINATURA NA ENTREGA)\b/.test(trecho);
  });
}

  function requerAssinatura(s, p) {
    return p.pay === 'crediario' && (p.assinatura_entrega === true || assinaturaNaObservacao(p.obs) || assinaturaNaObservacao(s.obs));
  }

  function coordenadas(s) {
    const ler = (valor, limite) => {
      if (typeof valor !== 'number' && (typeof valor !== 'string' || !/^[+-]?\d+(?:\.\d+)?$/.test(valor.trim()))) return null;
      const numero = Number(valor);
      return Number.isFinite(numero) && Math.abs(numero) <= limite ? numero : null;
    };
    const lat = ler(s.lat, 90), lon = ler(s.lon, 180);
    return lat === null || lon === null ? '' : lat + ',' + lon;
  }

  function botaoSei(w) {
    if (!temParada(w)) return '';
    const bt = (a, t, cls) => '<button type="button" class="' + (cls || '') + '" data-a="' + a + '" data-id="' + esc(w.id) + '">' + t + '</button>';
    if (!(S.ui.sei || {})[w.id]) return bt('sei', 'Eu sei onde é a entrega');
    const bairro = String(w.parada.bairro ?? '').trim();
    return '<div class="salvar-local"><b>É no lugar de sempre?</b><span>' + esc(w.nome) + (bairro ? ' · ' + esc(bairro) : '') + '</span><span>Confira se não é outra obra.</span>' + bt('seiSim', 'Sim, sei onde é', 'prim') + bt('seiNao', 'Não, cancelar') + '</div>';
  }

  function cardParada(s, i, bairro) {
    const done = !!S.est.done[s.id], falha = S.est.falha[s.id] || '';
    const marca = S.marcas[s.id], deOutro = marca && marca.motorista_id !== S.sess?.user?.id && ['entregue', 'nao_entregue'].includes(marca.tipo);
    const ponto = coordenadas(s), hasLoc = Boolean(ponto);
    const cls = done ? 'ok' : falha ? 'err' : hasLoc ? '' : 'semloc';
    const apelido = String(s.local_entrega?.nome || s.locNote || '').trim();
    const enderecoDoLocal = String(s.local_entrega?.endereco || s.busca || '');
    const enderecoOriginal = String(s.endereco || enderecoDoLocal);
    const regiao = [bairro, String(s.cidade ?? '').trim()].filter(Boolean);
    const enderecoComApelido = [...regiao, apelido, enderecoDoLocal].filter(Boolean).join(' · ');
    const endereco = apelido && enderecoOriginal === enderecoComApelido
      ? [...regiao, enderecoDoLocal].filter(Boolean).join(' · ') : enderecoOriginal;
    const restante = endereco.slice(bairro.length);
    const bairroNoEndereco = bairro && endereco.startsWith(bairro) && (!restante || /^[\s,·–—-]/.test(restante));
    const destaque = bairro ? '<span class="bairro-parada">' + esc(bairro) + '</span>' : '';
    let h = '<article class="card' + (done ? ' feito' : '') + (falha ? ' falhou' : '') + '">';
    h += '<div class="cab"><div class="n ' + cls + '"><i>' + (i + 1) + '</i></div><div><h2>' + esc(s.nome) + '</h2>' +
      (apelido ? '<div class="apelido-local">Local: ' + esc(apelido) + '</div>' : '') +
      (bairroNoEndereco ? '' : destaque) + '<div class="end">' +
      (bairroNoEndereco ? destaque + esc(restante) : esc(endereco)) + '</div></div></div>';
    if (s.prazo) h += '<span class="tag prazo">' + esc(s.prazo) + '</span>';
    const link = /^https:\/\/(?:(?:www\.)?google\.[a-z.]+\/maps(?=[/?#]|$)|maps\.google\.[a-z.]+(?=[/?#]|$)|maps\.app\.goo\.gl(?=[/?#]|$)|goo\.gl\/maps(?=[/?#]|$))/i.test(s.link_maps || '') ? s.link_maps : '';
    const locationStatus = s.location_status || (s.link_maps ? 'confirmed_pin' : (s.busca || s.local_entrega?.endereco ? 'address_only' : 'not_received'));
    const pino = locationStatus === 'confirmed_pin' && (link || hasLoc); // same rule as the map button
    const solta = liberada(s.id), motoristaSabe = solta || s.local_conhecido === true;
    h += '<span class="tag ' + (pino || motoristaSabe || locationStatus === 'address_confirmed' ? 'certo' : 'outro') + '">' +
      (pino ? '📍 Pino confirmado pelo cliente' :
        motoristaSabe ? '✓ Motorista sabe onde é' :
        locationStatus === 'not_needed' && !link && !hasLoc ? 'Sem link: cliente retira ou motorista já conhece o local.' :
        locationStatus === 'address_confirmed' ? '✓ Endereço confirmado pelo cliente' + (link || hasLoc ? '' : ' · sem pino') :
        locationStatus === 'address_only' ? '⚠ Endereço aproximado · sem pino confirmado' :
        '⚠ Localização não recebida · conferir endereço') + '</span>';
    if (s.veio_de) { const ont = new Date(hoje() + 'T12:00:00'); ont.setDate(ont.getDate() - 1); const dd = s.veio_de.slice(8) + '/' + s.veio_de.slice(5, 7); h += '<span class="tag ontem">' + (s.veio_de === ont.toISOString().slice(0, 10) ? 'DE ONTEM' : 'ATRASADA') + ' · ' + dd + ' · não foi entregue</span>'; }
    h += '<div class="resumo-pedidos">' + s.pedidos.map(p => '<span class="resumo-pedido ' + (['pago', 'receber', 'crediario'].includes(p.pay) ? p.pay : 'conferir') + '">Pedido <b>' + esc(p.num) + '</b> · ' + esc(requerAssinatura(s, p) ? 'Crediário · Assinar na entrega' : PAY[p.pay] || PAY.conferir) + '</span>' + (String(p.vendedor || '').trim() ? '<span class="vendedor">' + esc(primeiro(String(p.vendedor).trim())) + '</span>' : '')).join('') + '</div>';
    if (s.outroLocal) h += '<span class="tag outro">Entregar em outro endereço: ver detalhes.</span>';
    const fotoLocal = /^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(s.foto_local || '') ? s.foto_local : '';
    if (fotoLocal) h += '<span class="tag foto">Tem foto do local: ver detalhes.</span>';
    h += '<details class="detalhes-entrega" data-id="' + esc(s.id) + '"' + (S.ui.detalhes?.[s.id] ? ' open' : '') + '><summary><span class="quando-fechado">Ver detalhes da entrega</span><span class="quando-aberto">Recolher detalhes</span></summary><div class="detalhes-conteudo">';
    if (s.flags && s.flags.length) h += '<div class="flags"><b>Cadastro para corrigir:</b> ' + esc(s.flags.join(' ')) + '</div>';
    if (s.complemento) h += '<div class="obs"><b>Complemento:</b> ' + esc(s.complemento) + '</div>';
    if (s.obs) h += '<div class="obs"><b>Obs.:</b> ' + esc(s.obs) + '</div>';
    if (fotoLocal) h += '<figure class="foto-local"><img src="' + fotoLocal + '" alt="Foto do local de entrega" loading="lazy"><figcaption>Foto do local (enviada pelo cliente)</figcaption></figure>';
    s.pedidos.forEach((p, j) => {
      const key = s.id + '-' + j;
      h += '<section class="ped ' + p.pay + '"><h3>Pedido ' + esc(p.num) + '<small>' + esc(p.data) + ' · ' + esc(p.vendedor) + '</small></h3><ul>' + p.itens.map((t) => '<li>' + esc(t) + '</li>').join('') + '</ul>';
      if (p.jaLevou) h += '<span class="ja">Já levou na loja: ' + esc(p.jaLevou) + '</span>';
      const notaPagamento = p.pay === 'crediario' ? ({'Já assinou na loja. Fotografe a via assinada.':'Já assinou na loja.','Notinha. Confira a assinatura na via.':'Notinha.'}[p.payNote] || p.payNote) : p.payNote;
      h += '<div class="pay"><b>' + esc(PAY[p.pay] || PAY.conferir) + '</b><span>' + esc(notaPagamento) + '</span></div>';
      if (p.pay === 'receber') {
        const f = S.est.forma[key] || '';
        h += '<span>' + (f ? 'Recebido em ' + f.toLowerCase() : 'Como o cliente pagou?') + '</span><div class="formas">' + ['Dinheiro', 'Pix', 'Cartão'].map((x) => '<button type="button" class="' + (f === x ? 'sel' : '') + '" data-a="forma" data-k="' + key + '" data-v="' + x + '">' + x + '</button>').join('') + '</div>';
      }
      if (requerAssinatura(s, p)) {
        const tem = !!S.est.nota[key];
        h += '<span>A observação pede assinatura na entrega. Confira a via: se já estiver assinada, não peça de novo. Fotografe a via assinada.</span>';
        h += '<label class="btn cam' + (tem ? ' tem' : '') + '">' + (tem ? 'Tirar outra foto' : 'Fotografar notinha assinada') + '<input type="file" accept="image/*" capture="environment" data-a="nota" data-k="' + key + '" data-s="' + esc(s.id) + '" data-p="' + esc(p.num) + '"></label>';
        if (tem && S.fotoUrl[key]) h += '<div class="thumb"><img src="' + S.fotoUrl[key] + '" alt="Notinha assinada">Notinha assinada e fotografada.</div>';
        else if (tem) h += '<div class="thumb">Notinha fotografada.</div>';
      }
      h += '</section>';
    });

    (s.fones || []).forEach((f) => {
      h += '<div class="fone"><span>' + esc(f.label) + ': <b>' + esc(f.num) + '</b></span>' + (f.d ? '<a class="btn" href="' + waLink(f.d) + '">WhatsApp</a>' : '') + '<a class="btn" href="tel:' + esc(f.d || String(f.num).replace(/\D/g, '')) + '">Ligar</a></div>';
    });
    if (hasLoc) {
      h += '<div class="coordenadas"><span>Coordenadas: <b>' + esc(ponto) +
        '</b></span><button type="button" data-a="copiarCoordenadas" data-id="' + esc(s.id) +
        '">Copiar coordenadas</button><span role="status"></span></div>';
    } else h += pedirLocal(s);
    h += '</div></details>';
    // Destino do botão: coordenadas → link do Google Maps salvo na ficha. Sem nenhum dos dois não há botão: o endereço em texto fica no cartão (a busca pelo endereço da notinha achava o lugar errado).
    const maps = hasLoc ? 'https://www.google.com/maps/dir/?api=1&travelmode=driving&destination=' + ponto
      : link ? link
      : '';
    const rotulo = hasLoc ? 'Navegar' : 'Abrir local no mapa';
    h += '<div class="linha">' + (maps ? '<a class="btn ' + (hasLoc || link ? 'prim' : '') + '" href="' + esc(maps) + '" target="_blank" rel="noopener">' + rotulo + '</a>' : '<span class="aviso simples">' + (locationStatus === 'address_confirmed' ? 'O cliente confirmou: entregar no endereço acima.' : motoristaSabe ? 'Sem mapa: entrega liberada por quem conhece o local.' : 'Sem localização do cliente: o endereço está acima.') + '</span>') + '<button type="button" class="' + (done ? 'feitoBtn' : '') + '" data-a="done" data-id="' + esc(s.id) + '"' + (deOutro ? ' disabled' : '') + '>' + (done ? '✓ Entregue' : 'Entregar') + '</button></div>';
    if (S.ui.naoGuardou?.[s.id]) h += '<p class="aviso atencao" role="alert">Não foi guardado: o celular não conseguiu salvar. Toque de novo. Se continuar, avise a loja.</p>';
    h += localBox(s, hasLoc, link, deOutro);
    const quem = (S.est.sabe || {})[s.id]?.motorista_id; // empty when the release was made on another day: the marks are read per day
    if (motoristaSabe && intocada(s)) h += '<div class="salvar-local"><span>' + (!quem ? 'Um motorista disse' : quem === S.sess?.user?.id ? 'Você disse' : 'O outro motorista disse') + ' que sabe onde é esta entrega.</span><button type="button" data-a="seiDesfaz" data-id="' + esc(s.id) + '">Desfazer: não sei onde é</button></div>';
    if (foraDaRota(s.id) && !solta) h += '<p class="aviso atencao" role="status">A loja segurou esta entrega' + (deOutro ? '.' : ' depois do seu registro. O que você marcou continua guardado.') + '</p>';
    if (deOutro) h += '<p class="aviso atencao" role="status">' + (done ? 'Já entregue' : 'Já marcada como não entregue') + ' por outro motorista.</p>';
    if (S.conflito[s.id]) h += '<p class="aviso atencao" role="alert">Há uma marcação deste celular aguardando revisão: outro motorista já marcou esta entrega. Ela não será enviada automaticamente.</p>';
    if (S.ui.block[s.id]) h += '<span class="aviso atencao" role="status">Há pedido de assinatura na observação. Fotografe a via assinada antes de concluir.</span>';
    if (falha) h += '<div class="falha" role="status"><b>Não entregue: ' + esc(falha) + '</b><span>A loja é avisada e o pedido volta para a pauta.</span><button type="button" data-a="undo" data-id="' + esc(s.id) + '">Desfazer</button></div>';
    else if (!done && S.ui.dataOpen && S.ui.dataOpen[s.id]) { const m = S.ui.dataOpen[s.id], am = new Date(hoje() + 'T12:00:00'); am.setDate(am.getDate() + 1); h += '<div class="motivos"><b>' + esc(m) + '</b><label>Para quando é a entrega?<input type="date" id="nd-' + esc(s.id) + '" min="' + am.toISOString().slice(0, 10) + '"></label><span class="aviso atencao" role="status" id="ndm-' + esc(s.id) + '"></span><button type="button" data-a="motivoData" data-id="' + esc(s.id) + '" data-v="' + esc(m) + '">Enviar com esta data</button><button type="button" data-a="motivo" data-semdata="1" data-id="' + esc(s.id) + '" data-v="' + esc(m) + '">Não sei a data</button><button type="button" data-a="fechaFalha" data-id="' + esc(s.id) + '">Cancelar</button></div>'; }
    else if (!done && S.ui.failOpen[s.id]) h += '<div class="motivos"><b>O que aconteceu?</b>' + MOTIVOS.map((m) => '<button type="button" data-a="motivo" data-id="' + esc(s.id) + '" data-v="' + esc(m) + '">' + esc(m) + '</button>').join('') + '<button type="button" data-a="fechaFalha" data-id="' + esc(s.id) + '">Cancelar</button></div>';
    else if (!done && !deOutro) h += '<button type="button" data-a="abreFalha" data-id="' + esc(s.id) + '" class="falhaBtn">Não consegui entregar</button>';
    return h + '</article>';
  }

  function primeiro(n) { const w = String(n).split(' ')[0]; return w.charAt(0) + w.slice(1).toLowerCase(); }
  // v39: motorista salva o ponto onde está; vira SUGESTÃO para a Agenda (a loja confirma). Só sem link e sem coordenadas; não mexe no "Entregar".
  const PRECISAO_BOA = 50;
  const ERRO_GPS = { 1: 'Permissão de localização negada. Libere a localização para este app nas configurações do celular e tente de novo.', 2: 'Não consegui a localização: o GPS parece desligado ou sem sinal. Ligue a localização e tente de novo.', 3: 'A localização demorou demais. Vá para um lugar aberto e tente de novo.' };
  const horaCurta = (v) => new Date(v).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  function localBox(s, hasLoc, link, deOutro) {
    if (hasLoc || link || deOutro || foraDaRota(s.id)) return ''; // held: the database refuses a point for a stop outside the route
    const u = (S.ui.loc || {})[s.id], salvo = (S.est.local || {})[s.id], id = esc(s.id);
    const bt = (a, t, cls) => '<button type="button" class="' + (cls || '') + '" data-a="' + a + '" data-id="' + id + '">' + t + '</button>';
    let h = '';
    if (!u) h = salvo ? '<span class="ok" role="status">✓ Local salvo às ' + horaCurta(salvo.em) + ' (precisão ±' + salvo.prec + ' m). A loja confere antes de usar.</span>' + bt('locAbrir', 'Salvar de novo')
      : bt('locAbrir', '📍 Salvar este local');
    else if (u.fase === 'pergunta') h = '<b>Você está no local da entrega agora?</b><span>O celular pega a localização só agora, uma vez.</span>' + bt('locPegar', 'Sim, estou no local', 'prim') + bt('locFechar', 'Não, cancelar');
    else if (u.fase === 'buscando') h = '<span role="status">Pegando a localização… pode levar alguns segundos.</span>' + bt('locFechar', 'Cancelar');
    else if (u.fase === 'ponto') h = u.prec > PRECISAO_BOA
      ? '<span class="aviso atencao" role="alert">Precisão ruim: ±' + u.prec + ' m. Vá para um lugar aberto, perto de onde descarrega, e tente de novo.</span>' + bt('locPegar', 'Tentar de novo', 'prim') + bt('locSalvar', 'Salvar mesmo assim') + bt('locFechar', 'Cancelar')
      : '<span role="status">Localização pegada: precisão de ±' + u.prec + ' m.</span>' + bt('locSalvar', 'Salvar este local', 'prim') + bt('locPegar', 'Pegar de novo') + bt('locFechar', 'Cancelar');
    else if (u.fase === 'enviando') h = '<span role="status">Salvando… aguarde a confirmação da loja.</span>';
    else h = '<span class="aviso erro" role="alert">' + esc(u.msg) + '</span>' + bt(u.retry ? 'locSalvar' : 'locPegar', u.retry ? 'Tentar salvar de novo' : 'Tentar de novo', 'prim') + bt('locFechar', 'Cancelar');
    return '<div class="salvar-local">' + h + '</div>';
  }
  async function acaoLocal(a, id) {
    const L = (S.ui.loc ||= {}), s = achar(id); if (!s) return;
    const set = (v) => { L[id] = v; render(); };
    if (a === 'locFechar') { delete L[id]; return render(); }
    if (a === 'locAbrir') return set({ fase: 'pergunta' });
    if (a === 'locPegar') {
      if (!navigator.geolocation) return set({ fase: 'erro', msg: 'Este celular não informa a localização.' });
      const tk = uid(); set({ fase: 'buscando', tk: tk });
      const r = await new Promise((ok) => navigator.geolocation.getCurrentPosition((p) => ok({ p: p }), (e) => ok({ e: e }), { enableHighAccuracy: true, timeout: 20000, maximumAge: 0 }));
      if (!L[id] || L[id].tk !== tk) return; // cancelado enquanto buscava
      if (r.e) return set({ fase: 'erro', msg: ERRO_GPS[r.e.code] || ERRO_GPS[2] });
      const c = r.p.coords;
      return set({ fase: 'ponto', cod: s.cod, data: S.data, lat: c.latitude, lon: c.longitude, prec: Math.round(c.accuracy), em: new Date(r.p.timestamp || Date.now()).toISOString(), cid: uid() });
    }
    if (a === 'locSalvar') {
      const u = L[id]; if (!u || u.lat == null) return;
      const falhou = (msg) => set(Object.assign({}, u, { fase: 'erro', retry: true, msg: msg }));
      if (u.cod !== s.cod || u.data !== S.data) { delete L[id]; render(); return alert('A lista mudou depois que você pegou a localização. Pegue de novo no local.'); }
      if (!navigator.onLine) return falhou('Sem internet: o local NÃO foi salvo. Tente de novo quando tiver sinal.');
      set(Object.assign({}, u, { fase: 'enviando' }));
      if (!DEMO) {
        const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 15000);
        try {
          await api('/rest/v1/entregas_locais_salvos', { method: 'POST', signal: ctl.signal, headers: { 'Content-Type': 'application/json', Prefer: 'return=minimal' },
            body: JSON.stringify({ client_id: u.cid, data: u.data, parada: s.id, codigo_cliente: s.cod == null || s.cod === '' ? null : String(s.cod), pedidos: (s.pedidos || []).map((p) => String(p.num)), lat: u.lat, lon: u.lon, precisao_m: u.prec, capturado_em: u.em }) });
        } catch (e) {
          // 409 = mesmo client_id já gravado (tentativa anterior chegou, resposta se perdeu): está salvo
          if (!/^409/.test(e.message)) return falhou(e.name === 'AbortError' ? 'A loja demorou e não confirmou: o local NÃO foi salvo. Tente de novo.' : 'A loja não confirmou: o local NÃO foi salvo. Tente de novo.');
        } finally { clearTimeout(t); }
      }
      (S.est.local ||= {})[id] = { em: new Date().toISOString(), prec: u.prec }; await salvarEstado();
      delete L[id]; render();
    }
  }
  function pedirLocal(s) {
    const cel = ((s.fones || []).find((f) => f.d) || {}).d || '';
    const nums = s.pedidos.map((p) => p.num).join(' e ');
    const msg = 'Olá, ' + primeiro(s.nome) + '! Tudo bem?\nAqui é o pessoal da entrega da Talento Materiais de Construção. 🚚\nEstamos organizando a entrega do seu pedido nº ' + nums + ' e precisamos da localização do lugar onde vamos descarregar.\nPode nos mandar por aqui? É só tocar no 📎 (clipe), escolher "Localização" e depois "Enviar localização atual", de preferência estando no local da obra.\nSe puder, mande também uma foto de onde quer que o material fique.\nObrigado!';
    const ret = 'Localização: ' + s.nome + (s.cod ? ' (cód. ' + s.cod + ')' : '') + ' · Pedido ' + nums;
    return '<div class="pedir"><b>Sem localização salva. Mensagem pronta para pedir:</b><p>' + esc(msg) + '</p>' + (cel ? '<a class="btn" href="' + waLink(cel, msg) + '">Pedir localização no WhatsApp</a>' : '<span class="aviso simples">Sem celular válido no cadastro: pedir pela loja.</span>') + '<span><b>Depois que o cliente mandar:</b> encaminhe a localização ao grupo da loja e mande junto:</span><p><b>' + esc(ret) + '</b></p><a class="btn" href="' + waLink(LOJA_TEL, ret) + '">Enviar identificação para a loja</a></div>';
  }

  function fechamento() {
    const st = paradas();
    const nome = (s) => primeiro(s.nome) + ' (' + s.pedidos.map((p) => p.num).join(', ') + ')';
    const ent = st.filter((s) => S.est.done[s.id]), fal = st.filter((s) => S.est.falha[s.id]), pen = st.filter((s) => !S.est.done[s.id] && !S.est.falha[s.id]);
    // both drivers get the same list: payment and photo of the other's stops exist only on the other phone
    const deOutro = (s) => { const m = S.marcas[s.id]; return !!(m && m.motorista_id && S.sess && m.motorista_id !== S.sess.user.id && ['entregue', 'nao_entregue'].includes(m.tipo)); };
    const meu = (s) => !deOutro(s), falhou = (s) => nome(s) + ' – ' + S.est.falha[s.id].toLowerCase();
    let ct = 0, cf = 0; const rec = [];
    ent.filter(meu).forEach((s) => s.pedidos.forEach((p, j) => { const k = s.id + '-' + j; if (requerAssinatura(s, p)) { ct++; if (S.est.nota[k]) cf++; } if (p.pay === 'receber') rec.push(p.num + ': ' + (S.est.forma[k] || 'forma não marcada') + ' · ' + p.payNote); }));
    const linhas = ['Entregues: ' + (ent.filter(meu).map(nome).join(', ') || 'nenhuma'), 'Não entregues: ' + (fal.filter(meu).map(falhou).join('; ') || 'nenhuma'), 'Faltam: ' + (pen.map(nome).join(', ') || 'nenhuma'), 'Assinaturas indicadas: fotos ' + cf + ' de ' + ct, 'Recebido na entrega: ' + (rec.join('; ') || 'nada')];
    if (ent.some(deOutro)) linhas.push('Entregues por outro motorista: ' + ent.filter(deOutro).map(nome).join(', '));
    if (fal.some(deOutro)) linhas.push('Não entregues por outro motorista: ' + fal.filter(deOutro).map(falhou).join('; '));
    const txt = '*Fechamento das entregas ' + S.data.split('-').reverse().join('/') + (S.motorista ? ' – ' + S.motorista : '') + '*\n' + linhas.map((l) => '• ' + l).join('\n');
    return '<section class="fecha"><h2>Fechamento do dia</h2><div class="nums"><div><b>' + ent.length + '</b>entregues</div><div><b>' + fal.length + '</b>não entregues</div><div><b>' + pen.length + '</b>faltam</div></div><ul>' + linhas.map((l) => '<li>' + esc(l) + '</li>').join('') + '</ul><a class="btn" href="' + waLink(LOJA_TEL, txt) + '">Enviar fechamento para a loja</a></section>';
  }

  /* ---------- ações ---------- */
  const achar = (id) => (S.lista.stops || []).find((s) => s.id === id) || (S.lista.waits || []).find((w) => w.id === id && temParada(w))?.parada || (S.est.guardadas || {})[id];
  const naoDesfaz = (s) => foraDaRota(s.id) && !liberada(s.id) && registros(s) === 1 && !confirm( // last record on a held stop: clearing it takes the stop off the route
    'A loja segurou esta entrega. Se desfizer, ela sai da sua rota e você não consegue marcar de novo. Desfazer mesmo assim?');
  const faltaFoto = (s) => s.pedidos.some((p, j) => requerAssinatura(s, p) && !S.est.nota[s.id + '-' + j]);
  async function marcaDeOutro(id) {
    if (DEMO || !navigator.onLine) return false;
    // weak signal: go on with what the phone knows, as offline. sincronizar() checks again before sending.
    const sinal = limite(5000);
    try { await Promise.race([atualizarMarcacoes(sinal), new Promise((_, nao) => sinal.addEventListener('abort', () => nao(new Error('demorou'))))]); } catch (err) { console.warn('marcacoes', err); }
    const marca = S.marcas[id];
    if (!S.sess || !(marca && marca.motorista_id !== S.sess.user.id && ['entregue', 'nao_entregue'].includes(marca.tipo))) return false;
    alert('Outro motorista já marcou esta entrega. Confira a informação atualizada.');
    return true;
  }
  $('main').addEventListener('toggle', (ev) => {
    const el = ev.target;
    if (el.matches('.detalhes-entrega') && el.isConnected) (S.ui.detalhes ||= {})[el.dataset.id] = el.open;
  }, true);
  // blocked or not saved: take the driver to what is missing and shake it once
  function mostrarErro(id, alvo) {
    const el = $('main').querySelector('[data-a="done"][data-id="' + CSS.escape(id) + '"]')?.closest('.card').querySelector(alvo); if (!el) return;
    el.scrollIntoView({ block: 'center' }); (el.querySelector('input') || el).focus({ preventScroll: true }); el.classList.add('treme');
  }
  const gravando = new Set(); // stops being marked: a second tap must not undo the first
  $('main').addEventListener('click', async (ev) => {
    const b = ev.target.closest('[data-a]'); if (!b || b.tagName === 'INPUT') return;
    const a = b.dataset.a, id = b.dataset.id;
    if (!['done', 'motivo', 'motivoData', 'undo'].includes(a)) return agir(b, a, id);
    if (gravando.has(id)) return;
    const antes = b.innerHTML; gravando.add(id); b.disabled = true; b.textContent = 'Registrando…'; if (a === 'done') b.classList.add('gravando');
    try { await agir(b, a, id); } finally {
      if (b.isConnected) { b.disabled = false; b.innerHTML = antes; b.classList.remove('gravando'); }
      setTimeout(() => gravando.delete(id), a === 'done' ? 800 : 0); // same place, opposite meaning: a nervous double tap comes within this
    }
  });
  async function agir(b, a, id) {
    if (a.startsWith('loc')) { await acaoLocal(a, id); return; }
    if (a === 'copiarCoordenadas') {
      const aviso = b.parentElement.querySelector('[role="status"]');
      try {
        await navigator.clipboard.writeText(coordenadas(achar(id)));
        aviso.textContent = 'Coordenadas copiadas.';
      } catch {
        aviso.textContent = 'Selecione os números acima para copiar.';
      }
      return;
    }
    if (a === 'pendentes') {
      S.ui.soPendentes = !S.ui.soPendentes;
      render();
      $('main').querySelector('.filtro-pendentes').focus();
      return;
    }
    if (a === 'bairro') {
      S.ui.bairro = b.dataset.bairro || null;
      render();
      $('main').querySelector('[data-a=bairro][aria-pressed="true"]')?.focus();
      return;
    }
    if (a === 'done') {
      const s = achar(id); // before the await: the list may change meanwhile
      if (S.est.done[id] && naoDesfaz(s)) return;
      const was = !!S.est.done[id]; // what the driver saw when he tapped
      if (await marcaDeOutro(id)) return;
      if (!!S.est.done[id] !== was) { render(); return; } // the store already had it
      if (!was && faltaFoto(s)) { S.ui.block[id] = true; S.ui.detalhes[id] = true; render(); mostrarErro(id, '.cam:not(.tem)'); return; }
      const est = S.est, falha = est.falha[id];
      est.done[id] = !was; if (!was) delete est.falha[id]; S.ui.block[id] = false;
      try {
        await salvarEstado(); await registrar(was ? 'entrega_desfeita' : 'entregue', { parada: id, pedidos: s.pedidos.map((p) => p.num) });
        if (S.ui.naoGuardou) delete S.ui.naoGuardou[id];
      } catch (err) { // not on the phone: never leave the card saying it is
        console.warn('guardar entrega', err);
        est.done[id] = was; if (falha) est.falha[id] = falha;
        if (est === S.est) salvarEstado().catch(() => {});
        (S.ui.naoGuardou ||= {})[id] = true; render(); mostrarErro(id, '[data-a="done"]'); return;
      }
    } else if (a === 'sei') { (S.ui.sei ||= {})[id] = true; }
    else if (a === 'seiNao') { delete S.ui.sei[id]; }
    else if (a === 'seiSim' || a === 'seiDesfaz') {
      const s = achar(id), tipo = a === 'seiSim' ? 'local_conhecido' : 'local_conhecido_desfeito';
      if (S.ui.sei) delete S.ui.sei[id];
      (S.est.sabe ||= {})[id] = { tipo: tipo, motorista_id: S.sess?.user?.id };
      await salvarEstado(); await registrar(tipo, { parada: id, pedidos: s.pedidos.map((p) => p.num) });
    } else if (a === 'abreFalha') { S.ui.failOpen[id] = true; }
    else if (a === 'fechaFalha') { S.ui.failOpen[id] = false; if (S.ui.dataOpen) delete S.ui.dataOpen[id]; }
    else if (a === 'motivo' && MOTIVOS_COM_DATA.includes(b.dataset.v) && !b.dataset.semdata) { S.ui.failOpen[id] = false; (S.ui.dataOpen = S.ui.dataOpen || {})[id] = b.dataset.v; }
    else if (a === 'motivo' || a === 'motivoData') {
      const s = achar(id);
      let nova = ''; // read before the await: marcaDeOutro redraws the card and empties the field
      if (a === 'motivoData') { const inp = $('nd-' + id); nova = inp ? inp.value : ''; if (!/^\d{4}-\d{2}-\d{2}$/.test(nova) || nova <= hoje()) { const m = $('ndm-' + id); if (m) m.textContent = 'Escolha uma data a partir de amanhã.'; if (inp) inp.focus(); return; } }
      if (await marcaDeOutro(id)) return;
      S.est.falha[id] = b.dataset.v + (nova ? ' · para ' + nova.slice(8) + '/' + nova.slice(5, 7) : ''); S.est.done[id] = false; S.ui.failOpen[id] = false; if (S.ui.dataOpen) delete S.ui.dataOpen[id];
      const dados = { parada: id, pedidos: s.pedidos.map((p) => p.num), motivo: b.dataset.v }; if (nova) dados.nova_data = nova;
      await salvarEstado(); await registrar('nao_entregue', dados);
    } else if (a === 'undo') {
      const s = achar(id);
      if (naoDesfaz(s) || await marcaDeOutro(id)) return;
      delete S.est.falha[id];
      await salvarEstado(); await registrar('falha_desfeita', { parada: id, pedidos: s.pedidos.map((p) => p.num) });
    } else if (a === 'forma') {
      const k = b.dataset.k;
      if (S.est.forma[k] === b.dataset.v && naoDesfaz(achar(k.replace(/-\d+$/, '')))) return;
      S.est.forma[k] = S.est.forma[k] === b.dataset.v ? '' : b.dataset.v;
      await salvarEstado(); await registrar('pagamento', { chave: k, forma: S.est.forma[k] });
    } else if (a === 'avisou') {
      S.est.avisou[id] = !S.est.avisou[id]; await salvarEstado(); await registrar('cliente_avisou', { espera: id, valor: S.est.avisou[id] });
    }
    render();
    // pulse the re-rendered button so a saved action is felt, not only read
    if (['done', 'motivo', 'motivoData', 'undo', 'forma', 'avisou'].includes(a)) {
      const sel = '[data-a="' + a + '"]' + ['id', 'k', 'v'].map((x) => b.dataset[x] ? '[data-' + x + '="' + CSS.escape(b.dataset[x]) + '"]' : '').join('');
      $('main').querySelector(sel)?.classList.add('pulso');
    }
  }
  $('chips').addEventListener('click', (ev) => {
    if (!ev.target.closest('.seg')) return;
    if (S.ui.amanha) voltarHoje();
    $('seguradas')?.scrollIntoView();
  });
  $('main').addEventListener('change', async (ev) => {
    const el = ev.target; if (el.dataset.a !== 'nota' || !el.files || !el.files[0]) return;
    const k = el.dataset.k, blob = await reduzir(el.files[0]), fk = S.data + '/' + k + '/' + uid();
    await fotoSet(fk, blob);
    if (S.fotoUrl[k]) URL.revokeObjectURL(S.fotoUrl[k]);
    S.fotoUrl[k] = URL.createObjectURL(blob); S.est.nota[k] = fk; S.ui.block[el.dataset.s] = false;
    await salvarEstado(); await registrar('foto_notinha', { chave: k, parada: el.dataset.s, pedido: el.dataset.p }, fk);
    render();
  });

  /* ---------- relato para o Painel Talento (precisa de internet; o texto fica na tela se falhar) ---------- */
  $('form-relato')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const f = ev.target, b = f.querySelector('button'), aviso = f.querySelector('[role="status"]');
    const d = new FormData(f);
    b.disabled = true; aviso.textContent = 'Enviando…';
    try {
      if (!DEMO) await api('/rest/v1/rpc/send_delivery_report', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ p_kind: d.get('kind'), p_description: d.get('description').trim(), p_impact: d.get('impact'), p_tela: tela, p_botao: toque }) });
      f.reset(); aviso.textContent = DEMO ? 'Demonstração: nada foi enviado.' : 'Relato enviado.';
      carregarMeus();
    } catch (err) {
      console.warn('relato', err);
      aviso.textContent = 'Não foi enviado. Confira a internet e toque em Enviar de novo.';
    } finally { b.disabled = false; }
  });

  /* ---------- onde o motorista estava (só nomes fixos, nunca texto de cliente) ---------- */
  const TOQUES = { done: 'Marcar entrega', undo: 'Desfazer', abreFalha: 'Não consegui entregar', fechaFalha: 'Cancelar', motivo: 'Escolher motivo', motivoData: 'Enviar com esta data', forma: 'Forma de pagamento', avisou: 'Avisar espera', sei: 'Eu sei onde é a entrega', seiSim: 'Sim, sei onde é', seiNao: 'Cancelar', seiDesfaz: 'Desfazer: não sei onde é', nota: 'Foto da notinha', copiarCoordenadas: 'Copiar coordenadas', pendentes: 'Só pendentes', bairro: 'Filtro de bairro', amanha: 'Amanhã', atualizar: 'Atualizar', enviarJa: 'Enviar agora' };
  let toque = null, tela = null;
  document.addEventListener('click', (ev) => {
    const b = ev.target.closest('button, a.btn');
    if (!b || b.closest('#relato, #dlgRelatos') || b.id === 'meusRelatos') return;
    toque = TOQUES[b.dataset.a || b.id] || 'Outro botão';
    tela = $('amanha') && $('amanha').getAttribute('aria-pressed') === 'true' ? 'Entregas de amanhã' : 'Entregas de hoje';
  }, true);
  // "Falar": reconhecimento de voz do próprio navegador; some se não existir ou for bloqueado
  function ligarFalar(campo) {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR || !campo) return;
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'falar'; b.textContent = '🎤 Falar';
    let ouvindo = null;
    b.addEventListener('click', () => {
      if (ouvindo) { ouvindo.stop(); return; }
      const r = new SR(); r.lang = 'pt-BR'; r.interimResults = false;
      r.onresult = (e) => { const t = Array.from(e.results).map((x) => x[0].transcript).join(' ').trim(); campo.value = (campo.value ? campo.value.trim() + ' ' : '') + t; campo.value = campo.value.slice(0, 4000); };
      r.onerror = (e) => { if (['not-allowed', 'service-not-allowed', 'audio-capture'].includes(e.error)) b.hidden = true; };
      r.onend = () => { ouvindo = null; b.textContent = '🎤 Falar'; };
      try { r.start(); ouvindo = r; b.textContent = '■ Parar'; } catch (err) { b.hidden = true; }
    });
    campo.after(b);
  }
  ligarFalar($('form-relato')?.querySelector('textarea'));

  /* ---------- retorno dos relatos deste motorista (só leitura; sem sinal, a linha fica como está) ---------- */
  function pintarMeus(r){
    const linha=document.getElementById('meusRelatos'),lista=document.getElementById('listaRelatos');
    linha.hidden=!(r&&r.items&&r.items.length);
    if(linha.hidden)return;
    avisarResolvidos(r.items);
    linha.textContent='Seus relatos: '+r.open+' em andamento · '+r.done+' resolvidos';
    lista.replaceChildren(...r.items.map(x=>{
      const li=document.createElement('li'),data=document.createElement('small'),texto=document.createElement('p'),selo=document.createElement('b');
      data.textContent=new Date(x.created_at).toLocaleDateString('pt-BR');
      texto.textContent=x.d;
      selo.textContent=x.report_status==='resolved'||x.report_status==='closed'?'Resolvido':x.assignee?'Atribuído para '+x.assignee:x.report_status==='reviewing'?'Em análise':'Novo';
      li.append(data,texto,selo);if(x.recado_dono){const n=document.createElement('span');n.className='recado';n.textContent='Recado: '+x.recado_dono;li.append(n);}return li;
    }));
  }
  // avisa uma vez por relato resolvido, neste celular
  function avisarResolvidos(items) {
    const vistos = JSON.parse(localStorage.getItem('relatosAvisados') || '[]');
    const novos = items.filter(x => ['resolved', 'closed'].includes(x.report_status) && !vistos.includes(x.created_at));
    if (!novos.length) return;
    localStorage.setItem('relatosAvisados', JSON.stringify(vistos.concat(novos.map(x => x.created_at)).slice(-50)));
    const toast = document.createElement('div');
    toast.className = 'toast-relato'; toast.setAttribute('role', 'status');
    toast.textContent = novos.length === 1 ? '✅ Seu relato foi resolvido' : '✅ ' + novos.length + ' relatos seus foram resolvidos';
    document.body.appendChild(toast);
    setTimeout(() => toast.remove(), 3000);
  }
  async function carregarMeus() {
    if (DEMO || !S.sess) return;
    try { const r = await api('/rest/v1/rpc/meus_relatos', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }); pintarMeus(await r.json()); }
    catch (err) { console.warn('meus relatos', err); }
  }
  $('meusRelatos')?.addEventListener('click', () => $('dlgRelatos').showModal());

  /* ---------- login (uma vez por celular) ---------- */
  function moldura(titulo, sub, corpo) {
    return '<div class="ltopo"><img src="logo.png" alt="Talento Construção, Móveis e Decoração"></div>' +
      '<div class="lcard"><h1>' + esc(titulo) + '</h1><p class="lsub">' + esc(sub) + '</p>' + corpo + '</div>' +
      '<p class="lrodape">Talento Materiais de Construção · Santa Rosa do Sul/SC</p>';
  }
  // Login screen: art on top, choices in the thumb zone. Social buttons show only for providers listed in CFG.provedores.
  const PROVEDORES = { apple: 'Continuar com a Apple', google: 'Continuar com o Google' };
  const ICONE = {
    apple: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M16.4 12.6c0-2.4 2-3.5 2.1-3.6-1.1-1.7-2.9-1.9-3.5-1.9-1.5-.2-2.9.9-3.7.9-.8 0-1.9-.9-3.2-.8-1.6 0-3.2 1-4 2.4-1.7 3-.4 7.4 1.2 9.8.8 1.2 1.8 2.5 3 2.4 1.2 0 1.7-.8 3.2-.8s1.9.8 3.2.8c1.3 0 2.2-1.2 3-2.4.9-1.4 1.3-2.7 1.3-2.8 0 0-2.6-1-2.6-4zM14 5.4c.7-.8 1.1-1.9 1-3-1 0-2.1.7-2.8 1.5-.6.7-1.2 1.8-1 2.9 1.1.1 2.1-.6 2.8-1.4z"/></svg>',
    google: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#4285F4" d="M23.5 12.3c0-.8-.1-1.6-.2-2.3H12v4.4h6.5c-.3 1.5-1.1 2.7-2.4 3.6v3h3.9c2.3-2.1 3.5-5.2 3.5-8.7z"/><path fill="#34A853" d="M12 24c3.2 0 6-1.1 7.9-2.9l-3.9-3c-1.1.7-2.4 1.2-4 1.2-3.1 0-5.7-2.1-6.6-4.9h-4v3.1C3.4 21.4 7.4 24 12 24z"/><path fill="#FBBC05" d="M5.4 14.4c-.2-.7-.4-1.5-.4-2.4s.1-1.6.4-2.4V6.5h-4C.5 8.2 0 10 0 12s.5 3.8 1.4 5.5l4-3.1z"/><path fill="#EA4335" d="M12 4.8c1.8 0 3.3.6 4.6 1.8l3.4-3.4C17.9 1.2 15.2 0 12 0 7.4 0 3.4 2.6 1.4 6.5l4 3.1c.9-2.8 3.5-4.8 6.6-4.8z"/></svg>',
    email: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" d="M3 5h18v14H3zM3 6l9 7 9-7"/></svg>'
  };
  const ARTE = '<svg class="larte" viewBox="0 0 240 150" role="img" aria-label="Caminhão de entregas da Talento">' +
    '<circle cx="120" cy="72" r="66" fill="#fdecea"/><path d="M28 118h184" stroke="#d0cdcd" stroke-width="3" stroke-linecap="round" stroke-dasharray="2 10"/>' +
    '<rect x="44" y="52" width="92" height="56" rx="8" fill="#c62828"/><path d="M136 66h30l18 20v22h-48z" fill="#8e1f1f"/><path d="M144 72h19l12 14h-31z" fill="#fdecea"/>' +
    '<rect x="58" y="64" width="26" height="20" rx="3" fill="#fff" opacity=".9"/><rect x="92" y="64" width="30" height="20" rx="3" fill="#fff" opacity=".9"/>' +
    '<circle cx="70" cy="110" r="11" fill="#2b292a"/><circle cx="70" cy="110" r="4" fill="#fff"/><circle cx="164" cy="110" r="11" fill="#2b292a"/><circle cx="164" cy="110" r="4" fill="#fff"/></svg>';
  async function telaLogin(msg, modo) {
    const L = $('login'); L.hidden = false;
    const salvo = (await kvGet('emailLembrado')) || '';
    const ultimo = await kvGet('ultimoLogin');
    const etiqueta = (m) => ultimo === m ? '<span class="lultimo">Último usado</span>' : '';
    const alerta = msg ? '<p class="aviso erro" role="alert">' + esc(msg) + '</p>' : '';
    const rodape = '<p class="llegal"><a href="privacidade.html">Política de privacidade</a><span aria-hidden="true">·</span><a href="termos.html">Termos de uso</a></p>';
    if (modo !== 'email') {
      const soc = (CFG.provedores || []).filter((p) => PROVEDORES[p]);
      L.innerHTML = '<div class="lnova"><div class="lhero">' + ARTE + '<img src="logo.png" alt="Talento Construção, Móveis e Decoração"></div>' +
        '<div class="lacoes">' + alerta +
        soc.map((p) => '<button type="button" class="lprov lprov-' + p + '" data-prov="' + p + '">' + ICONE[p] + '<span>' + PROVEDORES[p] + '</span>' + etiqueta(p) + '</button>').join('') +
        '<button type="button" class="lprov lprov-email" data-prov="email">' + ICONE.email + '<span>Continuar com e-mail</span>' + etiqueta('email') + '</button>' +
        rodape + '</div></div>';
      L.querySelectorAll('[data-prov]').forEach((b) => b.onclick = () => {
        const p = b.dataset.prov;
        if (p === 'email') return telaLogin('', 'email');
        if (!navigator.onLine) return telaLogin('Sem internet. Para entrar a primeira vez precisa de sinal ou Wi-Fi.');
        b.disabled = true; b.querySelector('span').textContent = 'Abrindo…';
        kvSet('loginTentado', p).then(() => { location.href = CFG.supabaseUrl + '/auth/v1/authorize?provider=' + p + '&redirect_to=' + encodeURIComponent(location.origin + location.pathname); });
      });
      return;
    }
    L.innerHTML = '<div class="lnova lnova-email"><div class="lacoes">' +
      '<button type="button" id="lVoltar" class="lvoltar">← Outras opções</button><h1>Entrar com e-mail</h1>' + alerta +
      '<form id="lForm" method="post" action="#" autocomplete="on">' +
      '<label for="lEmail">E-mail</label><input id="lEmail" name="email" type="email" inputmode="email" autocomplete="username" autocapitalize="none" spellcheck="false" required value="' + esc(salvo) + '">' +
      '<label for="lSenha">Senha</label><div class="senha"><input id="lSenha" name="password" type="password" autocomplete="current-password" required><button type="button" id="lVer" aria-label="Mostrar senha">Mostrar</button></div>' +
      '<label class="lembrar"><input id="lLembrar" type="checkbox" ' + (salvo || !msg ? 'checked' : '') + '> Lembrar meu e-mail neste celular</label>' +
      '<button type="submit" class="prim" id="lOk">Entrar</button>' +
      '<p class="dica">Quando o celular perguntar <b>"Salvar senha?"</b>, toque em <b>Salvar</b>. Assim, se precisar entrar de novo, o iPhone ou o Android preenchem a senha sozinhos.</p></form>' + rodape + '</div></div>';
    $('lVoltar').onclick = () => telaLogin();
    $('lVer').onclick = () => { const i = $('lSenha'); const ver = i.type === 'password'; i.type = ver ? 'text' : 'password'; $('lVer').textContent = ver ? 'Esconder' : 'Mostrar'; $('lVer').setAttribute('aria-label', ver ? 'Esconder senha' : 'Mostrar senha'); };
    (salvo ? $('lSenha') : $('lEmail')).focus();
    $('lForm').onsubmit = async (ev) => {
      ev.preventDefault();
      const email = $('lEmail').value.trim(); $('lOk').disabled = true; $('lOk').textContent = 'Entrando…';
      try {
        await entrar(email, $('lSenha').value);
        await kvSet('emailLembrado', $('lLembrar').checked ? email : '');
        await kvSet('ultimoLogin', 'email');
        $('lSenha').type = 'password';
        setTimeout(() => { L.hidden = true; L.innerHTML = ''; iniciar(); }, 400);
      } catch (e) { telaLogin(navigator.onLine ? (e.message === 'Login não aceito' ? 'Não entrou. Confira o e-mail e a senha.' : 'Não consegui falar com a loja. Confira o sinal e tente de novo.') : 'Sem internet. Para entrar a primeira vez precisa de sinal ou Wi-Fi.', 'email'); }
    };
  }
  // Return from Apple/Google: Supabase puts the session in the URL hash. Returns true when it showed an error screen.
  async function voltaDoProvedor() {
    const h = new URLSearchParams(location.hash.slice(1));
    if (!h.get('access_token') && !h.get('error')) return;
    history.replaceState(null, '', location.pathname + location.search); // tokens must not stay in the address bar
    const p = await kvGet('loginTentado'); await kvSet('loginTentado', null);
    if (h.get('error')) { telaLogin('Não entrou pelo ' + (p === 'apple' ? 'Apple' : 'Google') + '. Tente de novo ou use o e-mail.'); return true; }
    const r = await fetch(CFG.supabaseUrl + '/auth/v1/user', { headers: { apikey: CFG.anonKey, Authorization: 'Bearer ' + h.get('access_token') } });
    if (!r.ok) { telaLogin('Não entrou. Tente de novo ou use o e-mail.'); return true; }
    S.sess = { access_token: h.get('access_token'), refresh_token: h.get('refresh_token'), expires_in: +h.get('expires_in'), token_type: 'bearer', user: await r.json() };
    await kvSet('sessao', S.sess); if (PROVEDORES[p]) await kvSet('ultimoLogin', p);
  }

  /* ---------- PIN: pedido uma vez por dia, funciona sem internet ---------- */
  const PIN_TENTATIVAS = 5;
  let travado = false;
  async function hashPin(pin, salt) {
    const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveBits']);
    const b = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: new Uint8Array(salt), iterations: 150000, hash: 'SHA-256' }, k, 256);
    return Array.from(new Uint8Array(b));
  }
  const igual = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
  const campoPin = (id, rot) => '<label for="' + id + '">' + rot + '</label><input id="' + id + '" type="password" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" autocomplete="off" required class="pin">';
  function telaCriarPin(msg) {
    return new Promise((ok) => {
      const L = $('login'); L.hidden = false; travado = true;
      L.innerHTML = moldura('Crie seu PIN', '4 números para abrir o app. Ele será pedido uma vez por dia e funciona mesmo sem sinal.', '' + (msg ? '<p class="aviso erro" role="alert">' + esc(msg) + '</p>' : '') +
        '<form id="pForm">' + campoPin('p1', 'PIN (4 números)') + campoPin('p2', 'Repita o PIN') + '<button type="submit" class="prim">Salvar PIN</button></form>');
      $('p1').focus();
      $('pForm').onsubmit = async (ev) => {
        ev.preventDefault();
        const a = $('p1').value, b = $('p2').value;
        if (!/^\d{4}$/.test(a)) return ok(telaCriarPin('O PIN precisa ter 4 números.'));
        if (a !== b) return ok(telaCriarPin('Os dois PINs não são iguais.'));
        if (/^(\d)\1{3}$/.test(a) || '0123456789'.includes(a) || '9876543210'.includes(a)) return ok(telaCriarPin('Escolha um PIN menos óbvio (nada de 1111 ou 1234).'));
        const salt = Array.from(crypto.getRandomValues(new Uint8Array(16)));
        await kvSet('pin', { salt: salt, hash: await hashPin(a, salt) });
        await kvSet('pinErros', 0); await kvSet('desbloqueio', Date.now());
        L.hidden = true; L.innerHTML = ''; travado = false; ok();
      };
    });
  }
  function telaPin(msg) {
    return new Promise((ok) => {
      const L = $('login'); L.hidden = false; travado = true;
      L.innerHTML = moldura('Digite seu PIN', S.motorista ? 'Olá, ' + S.motorista + '.' : 'Para continuar, digite seu PIN.', '' + (msg ? '<p class="aviso erro" role="alert">' + esc(msg) + '</p>' : '') +
        '<form id="pForm">' + campoPin('p1', 'PIN') + '<button type="submit" class="prim">Abrir</button></form><button type="button" id="pEsqueci" class="link">Esqueci o PIN</button>');
      $('p1').focus();
      $('pEsqueci').onclick = () => sairDoCelular('Entre com e-mail e senha para criar um PIN novo.');
      $('pForm').onsubmit = async (ev) => {
        ev.preventDefault();
        const P = await kvGet('pin');
        if (P && igual(await hashPin($('p1').value, P.salt), P.hash)) {
          await kvSet('pinErros', 0); await kvSet('desbloqueio', Date.now());
          L.hidden = true; L.innerHTML = ''; travado = false; return ok();
        }
        const n = ((await kvGet('pinErros')) || 0) + 1; await kvSet('pinErros', n);
        if (n >= PIN_TENTATIVAS) return sairDoCelular('PIN errado 5 vezes. Por segurança, entre de novo com e-mail e senha.');
        ok(telaPin('PIN errado. Restam ' + (PIN_TENTATIVAS - n) + ' tentativa(s).'));
      };
    });
  }
  async function sairDoCelular(msg) {
    // Tira o acesso deste celular, mas NÃO apaga o que ainda não foi enviado (fila e fotos ficam guardadas).
    S.sess = null; travado = false; S.ui.bairro = null;
    S.ui.soPendentes = false;
    await kvSet('sessao', null); await kvSet('pin', null); await kvSet('pinErros', 0);
    telaLogin(msg);
  }
  async function conferirTrava() { // true = a PIN was just accepted
    if (DEMO || travado || !S.sess) return;
    const P = await kvGet('pin');
    if (!P) { await telaCriarPin(); return; }
    const t = (await kvGet('desbloqueio')) || 0;
    if (new Date(t).toDateString() !== new Date().toDateString()) { await telaPin(); return true; }
  }
  const travaEAtualiza = async () => { if (await conferirTrava()) atualizarLista(); }; // the update was refused while the PIN was on screen
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') travaEAtualiza(); });
  setInterval(travaEAtualiza, 30000);

  /* ---------- início ---------- */
  async function iniciar() {
    S.ui.bairro = null;
    S.ui.soPendentes = false;
    S.est = (await kvGet(estKey())) || S.est;
    S.marcas = Object.assign({}, S.est.outros);
    for (const k of Object.keys(S.est.nota || {})) { const b = await fotoGet(S.est.nota[k]); if (b) S.fotoUrl[k] = URL.createObjectURL(b); }
    if (!DEMO) {
      if (!S.sess && await voltaDoProvedor()) return; // error screen already shown
      S.sess = S.sess || (await kvGet('sessao'));
      if (!S.sess) return telaLogin();
      S.motorista = (S.sess.user && S.sess.user.user_metadata && S.sess.user.user_metadata.nome) || '';
      $('quem').textContent = S.motorista ? 'Motorista: ' + S.motorista : '';
      await conferirTrava();
    } else $('quem').textContent = 'Demonstração com os 15 cupons do lote';
    S.lista = await kvGet('lista-' + S.data);
    const info = await kvGet('lista-info-' + S.data) || {};
    S.pautaAtualizadaEm = info.atualizadaEm || null; S.pautaConferidaEm = info.conferidaEm || null;
    S.resumoPauta = info.resumo || '';
    await contarFila();
    render();
    carregarMeus();
    await atualizarLista();
    await contarFila(); sincronizar();
    limparAntigos().catch(() => {});
  }

  /* ---------- lista sempre atual: a agenda pode mudar durante o dia (remarcação, cancelamento) ---------- */
  let atualizando = false;
  function resumirPauta(antes, depois) {
    if (!antes) return '';
    // the driver's route: a released stop counts even while the store's list still has it in waits, and moving to stops is not news
    const rota = (lista) => (lista.stops || []).filter((s) => !seguraDeNovo(s)).concat((lista.waits || []).filter((w) => temParada(w) && sabe(w.id, 'local_conhecido')).map((w) => w.parada));
    const porId = (lista) => new Map(rota(lista).map(s => [s.id, JSON.stringify({ ...s, local_conhecido: undefined })]));
    const anterior = porId(antes), atual = porId(depois);
    const idsSeg = (lista, naRota) => new Set((lista.waits || []).filter((w) => w.segurada).concat((lista.stops || []).filter(seguraDeNovo)).map((w) => w.id).filter((id) => !naRota.has(id)));
    const segAntes = idsSeg(antes, anterior), segDepois = idsSeg(depois, atual);
    const novasSeg = [...segDepois].filter((id) => !segAntes.has(id));
    const canceladas = novasSeg.filter((id) => anterior.has(id) && (sabe(id, 'local_conhecido') || (antes.stops || []).some((s) => s.id === id && s.local_conhecido === true)) && intocada({ id: id, pedidos: [] })).length; // the material may already be on the truck
    const seguradas = novasSeg.length - canceladas;
    let novas = 0, retiradas = 0, alteradas = 0;
    for (const [id, dados] of atual) {
      if (!anterior.has(id)) novas++;
      else if (dados !== anterior.get(id)) alteradas++;
    }
    for (const id of anterior.keys()) if (!atual.has(id) && !segDepois.has(id)) retiradas++;
    const partes = [
      canceladas && (canceladas === 1 ? '1 entrega liberada pelo motorista voltou a ficar segurada: não carregar' : canceladas + ' entregas liberadas pelo motorista voltaram a ficar seguradas: não carregar'),
      novas && (novas === 1 ? '1 entrega nova' : novas + ' entregas novas'),
      retiradas && (retiradas === 1 ? '1 entrega retirada' : retiradas + ' entregas retiradas'),
      seguradas && (seguradas === 1 ? '1 entrega segurada' : seguradas + ' entregas seguradas'),
      alteradas && (alteradas === 1 ? '1 entrega alterada' : alteradas + ' entregas alteradas')
    ].filter(Boolean);
    return partes.length ? partes.join(', ') + '.' : 'A ordem das paradas ou outros detalhes da lista mudaram.';
  }

  async function atualizarLista() {
    if (atualizando || travado || (!DEMO && !S.sess)) return 'ocupado';
    if (S.data !== hoje()) { // virou o dia com o app aberto: troca para a lista de hoje
      S.ui.bairro = null;
      S.ui.soPendentes = false; S.busca = '';
      S.data = hoje(); S.est = (await kvGet(estKey())) || { done: {}, falha: {}, nota: {}, forma: {}, avisou: {} };
      S.marcas = Object.assign({}, S.est.outros); S.conflito = {};
      S.lista = await kvGet('lista-' + S.data);
      const info = await kvGet('lista-info-' + S.data) || {};
      S.pautaAtualizadaEm = info.atualizadaEm || null; S.pautaConferidaEm = info.conferidaEm || null;
      S.resumoPauta = info.resumo || '';
      if (S.ui.amanha) voltarHoje(); else render();
    }
    if (!navigator.onLine && !DEMO) return 'offline';
    atualizando = true;
    try {
      const resposta = await baixarLista(); S.busca = 'ok';
      if (resposta) {
        const nova = DEMO ? resposta : resposta.conteudo;
        const atualizadaEm = DEMO ? new Date().toISOString() : resposta.atualizado_em;
        const mudou = JSON.stringify(nova) !== JSON.stringify(S.lista);
        if (mudou) S.resumoPauta = resumirPauta(S.lista, nova);
        await guardarParadas(nova);
        S.lista = nova; S.pautaAtualizadaEm = atualizadaEm || null; S.pautaConferidaEm = new Date().toISOString();
        await kvSet('lista-' + S.data, nova);
        await kvSet('lista-info-' + S.data, { atualizadaEm: S.pautaAtualizadaEm, conferidaEm: S.pautaConferidaEm, resumo: S.resumoPauta });
        if (mudou) render(); else pintarPauta(); // before the marks: a weak signal must not keep a held stop on screen with buttons
        if (!DEMO) await atualizarMarcacoes();
        return mudou ? 'mudou' : 'igual';
      } else { S.pautaConferidaEm = new Date().toISOString(); if (!S.lista) render(); if (!DEMO) await atualizarMarcacoes(); else pintarPauta(); return 'igual'; }
    } catch (e) {
      console.warn('lista', e);
      if (/Sess[aã]o expirada/.test(String(e && e.message))) { await sairDoCelular('Sua sessão expirou. Entre de novo com e-mail e senha.'); return 'sessao'; }
      if (S.busca !== 'ok') S.busca = 'falhou';
      if (!S.lista) render();
      return 'erro';
    } finally { atualizando = false; }
  }
  /* 09/12: consulta da lista do próximo dia de entrega (domingo pula para segunda). Só leitura: nada é marcado. */
  const proximoDia = () => { const d = new Date(hoje() + 'T12:00:00'); d.setDate(d.getDate() + (d.getDay() === 6 ? 2 : 1)); return d.toISOString().slice(0, 10); };
  function pintarAmanha() {
    const A = S.ui.amanha, dia = A.data.slice(8) + '/' + A.data.slice(5, 7);
    let h = '<div class="consulta"><b>Entregas de ' + dia + ' · só para consulta</b><br>Não dá para marcar nada aqui. A lista ainda pode mudar até lá.</div>';
    if (A.erro) h += '<p class="vazio">' + esc(A.erro) + '</p>';
    else if (!A.lista) h += '<p class="vazio">Carregando…</p>';
    else {
      const stops = A.lista.stops || [];
      if (!stops.length) h += '<p class="vazio">Nenhuma entrega programada para ' + dia + ' ainda.</p>';
      stops.forEach((s, i) => {
        const regiao = [s.bairro, s.cidade].map((x) => String(x ?? '').trim()).filter(Boolean).join(' · ');
        h += '<article class="card"><div class="cab"><div class="n"><i>' + (i + 1) + '</i></div><div><h2>' + esc(s.nome) + '</h2>' +
          (regiao ? '<div class="end">' + esc(regiao) + '</div>' : '') + '</div></div>' +
          (s.veio_de ? '<span class="tag ontem">Sobrou de hoje · se entregar hoje, marque na lista de hoje</span>' : '') +
          '<div class="resumo-pedidos">' + (s.pedidos || []).map((p) => '<span class="resumo-pedido conferir">Pedido <b>' + esc(p.num) + '</b></span>').join('') + '</div></article>';
      });
    }
    $('main').innerHTML = h;
  }
  function voltarHoje() { const b = $('amanha'); S.ui.amanha = null; b.textContent = 'Amanhã'; b.setAttribute('aria-pressed', 'false'); $('titulo').textContent = 'Entregas de hoje'; render(); }
  async function buscarAmanha() {
    const A = S.ui.amanha; let r = 'erro';
    try {
      let nova;
      if (DEMO) nova = await (await fetch('demo.json')).json();
      else { const j = await (await api('/rest/v1/listas?data=eq.' + A.data + '&select=conteudo&order=atualizado_em.desc&limit=1')).json(); nova = j.length ? j[0].conteudo : { stops: [] }; }
      r = JSON.stringify(nova) === JSON.stringify(A.lista) ? 'igual' : 'mudou';
      A.lista = nova; A.erro = '';
    } catch (e) {
      if (navigator.onLine === false) r = 'offline';
      if (!A.lista) A.erro = r === 'offline' ? 'Sem internet. Tente de novo com sinal.' : 'Não consegui buscar a lista. Toque em Atualizar.';
    }
    if (S.ui.amanha === A) render();
    return r;
  }
  (function () {
    const b = $('amanha'); if (!b) return;
    b.addEventListener('click', () => {
      if (S.ui.amanha) { voltarHoje(); return; }
      const data = proximoDia(); S.ui.amanha = { data: data, lista: null, erro: '' };
      b.textContent = 'Voltar a hoje'; b.setAttribute('aria-pressed', 'true'); $('titulo').textContent = 'Entregas de ' + data.slice(8) + '/' + data.slice(5, 7); render();
      buscarAmanha();
    });
  })();
  /* Atualização manual da pauta e dos registros locais. */
  (function () {
    const b = $('atualizar'); if (!b) return;
    const texto = b.innerHTML;
    b.addEventListener('click', async () => {
      if (b.disabled) return;
      b.disabled = true; b.textContent = 'Atualizando…';
      let r = 'erro';
      try { r = await atualizarLista(); if (S.ui.amanha && r !== 'sessao') r = await buscarAmanha(); await sincronizar(); } catch (e) { console.warn('atualizar', e); }
      const h = new Date(); const hora = String(h.getHours()).padStart(2, '0') + ':' + String(h.getMinutes()).padStart(2, '0');
      b.textContent = { mudou: '✔ Lista nova', igual: '✔ Em dia · ' + hora, offline: 'Sem internet', erro: 'Falhou, tente de novo', ocupado: 'Aguarde…', sessao: 'Entre de novo' }[r] || 'Falhou, tente de novo';
      setTimeout(() => { b.innerHTML = texto; b.disabled = false; }, 2500);
    });
  })();
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { atualizarLista(); carregarMeus(); } });
  window.addEventListener('online', atualizarLista);
  window.addEventListener('offline', pintarPauta);
  setInterval(() => { if (document.visibilityState === 'visible') atualizarLista(); }, 5 * 60000);

  /* ---------- limpeza: listas, marcações e fotos já enviadas de dias antigos ocupam espaço no celular ---------- */
  async function limparAntigos() {
    const limite = new Date(Date.now() - 7 * 86400000);
    const corte = limite.getFullYear() + '-' + String(limite.getMonth() + 1).padStart(2, '0') + '-' + String(limite.getDate()).padStart(2, '0');
    const pendentes = new Set((await filaAll()).map((e) => e.foto).filter(Boolean)); // foto ainda não enviada nunca é apagada
    const d = await db();
    await new Promise((ok) => {
      const t = d.transaction(['kv', 'fotos'], 'readwrite');
      t.objectStore('kv').openCursor().onsuccess = (ev) => { const c = ev.target.result; if (!c) return; const m = /^(?:lista|estado)-(\d{4}-\d{2}-\d{2})$/.exec(c.key); if (m && m[1] < corte) c.delete(); c.continue(); };
      t.objectStore('fotos').openCursor().onsuccess = (ev) => { const c = ev.target.result; if (!c) return; const dia = String(c.key).slice(0, 10); if (dia < corte && !pendentes.has(c.key)) c.delete(); c.continue(); };
      t.oncomplete = ok; t.onerror = ok;
    });
  }
  window.addEventListener('offline', pintarSinal);
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  iniciar();
})();

