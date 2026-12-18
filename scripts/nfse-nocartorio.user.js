// ==UserScript==
// @name         NFS-e Cartório — enviar atos do NoCartório
// @namespace    cartoriosja.nfse
// @version      0.6.1
// @description  Lê apresentante (nome, CPF/CNPJ, endereço) e atos registrados (selo, emolumentos, ISS) do protocolo no NoCartório e cria o rascunho da NFS-e no emissor local.
// @match        https://app.nocartorio.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_openInTab
// @grant        unsafeWindow
// @connect      *
// @homepageURL  https://leosan14.github.io/userscript-cartorio/
// @updateURL    https://leosan14.github.io/userscript-cartorio/scripts/nfse-nocartorio.user.js
// @downloadURL  https://leosan14.github.io/userscript-cartorio/scripts/nfse-nocartorio.user.js
// ==/UserScript==

(function () {
  'use strict';

  const W = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  const RX_PROTOCOLO = /\/admin\/manager\/v2\/protocol\/([0-9a-f-]{36})/i;

  // ---------------------------------------------------------------- configuração
  // Endereço do servidor e token PESSOAL (gerado no emissor em "Minha conta" → "Gerar token").
  const cfg = () => ({ url: GM_getValue('servidor', 'http://127.0.0.1:8765'), token: GM_getValue('token', '') });
  GM_registerMenuCommand('Configurar emissor NFS-e', () => {
    const u = prompt('Endereço do emissor (ex.: http://192.168.0.10:8765):', cfg().url);
    if (u) GM_setValue('servidor', u.replace(/\/+$/, ''));
    const k = prompt('Seu token pessoal (no emissor: Minha conta → Gerar token):', cfg().token);
    if (k !== null) GM_setValue('token', k.trim());
  });

  // Chamada ao emissor (fora do domínio do NoCartório) com o token pessoal
  function emissor(metodo, caminho, corpo) {
    const { url, token } = cfg();
    return new Promise((ok, falha) => {
      if (!token) return falha(new Error('Configure o emissor no menu do Tampermonkey/Violentmonkey (Configurar emissor NFS-e).'));
      GM_xmlhttpRequest({
        method: metodo, url: url + caminho, data: corpo ? JSON.stringify(corpo) : undefined, timeout: 20000,
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        onload: r => { let j = {}; try { j = JSON.parse(r.responseText); } catch (e) { /* */ } ok({ status: r.status, j }); },
        onerror: () => falha(new Error(`Não consegui falar com o emissor em ${url}. Ele está ligado?`)),
        ontimeout: () => falha(new Error('O emissor não respondeu a tempo.')),
      });
    });
  }

  // ---------------------------------------------------------------- utilitários
  // Valores do NoCartório vêm como "11,14" (string) ou 0 (número).
  const num = v => {
    if (v == null || v === '') return 0;
    if (typeof v === 'number') return v;
    const n = parseFloat(String(v).replace(/\./g, '').replace(',', '.'));
    return isNaN(n) ? 0 : n;
  };
  const brl = n => (Math.round(n * 100) / 100).toFixed(2).replace('.', ',');

  async function api(caminho) {
    const r = await fetch(caminho, {
      credentials: 'same-origin',
      headers: { Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
    });
    if (!r.ok) throw new Error(`NoCartório respondeu ${r.status} em ${caminho}`);
    return r.json();
  }

  // Props da página (Inertia). Primeiro tenta o estado vivo do Vue; se não der,
  // baixa o HTML da própria página e lê o JSON embutido (data-page).
  async function propsDaPagina() {
    try {
      const app = W.document.querySelector('#app');
      const pg = app && app.__vue_app__ && app.__vue_app__.config.globalProperties.$page;
      if (pg && pg.props && pg.props.protocol) return JSON.parse(JSON.stringify(pg.props));
    } catch (e) { /* segue para o plano B */ }
    const html = await (await fetch(location.href, { credentials: 'same-origin' })).text();
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const el = doc.querySelector('script[data-page]') || doc.querySelector('[data-page]');
    if (!el) throw new Error('Não encontrei os dados da página do protocolo.');
    const raw = el.tagName === 'SCRIPT' ? el.textContent : el.getAttribute('data-page');
    return JSON.parse(raw).props;
  }

  // Valor escolhido num campo de documento da parte
  const valorCampo = f => {
    if (!f) return '';
    if (f.readonlyValue) return String(f.readonlyValue);
    const s = f.fieldSelect && f.fieldSelect.initialSelection;
    return s && s[0] ? String(s[0].label || '') : '';
  };
  const campos = item => {
    const o = {};
    (item.fields || []).forEach(f => { o[f.fieldType.alias] = valorCampo(f); });
    return o;
  };

  // Documentos do perfil (tela Partes → Documentos). Pega a declaração de endereço
  // mais recente, qualquer que seja o tipo (residência, domicílio, sede…).
  async function enderecoDoPerfil(perfilId) {
    const html = await (await fetch(`/admin/manager/v2/profile/${perfilId}/document`, { credentials: 'same-origin' })).text();
    const el = new DOMParser().parseFromString(html, 'text/html').querySelector('script[data-page]');
    if (!el) return {};
    const docs = ((JSON.parse(el.textContent).props.documents || {}).data || [])
      .filter(d => /endere/i.test(d.document_type && d.document_type.name))
      .sort((a, b) => String(b.dates && b.dates.updated_at).localeCompare(String(a.dates && a.dates.updated_at)));
    if (!docs.length) return {};
    const v = {};
    // Campos por nome; o primeiro grupo é o mais atual
    for (const g of docs[0].document_fields || []) for (const f of g.fields || []) {
      const n = (f.document_field_type_name || '').toLowerCase();
      const k = n.startsWith('logradouro') ? 'logradouro' : n.startsWith('número') ? 'numero' :
                n.startsWith('complemento') ? 'complemento' : n.startsWith('bairro') ? 'bairro' :
                n.startsWith('cep') ? 'cep' : n.startsWith('cidade') ? 'cidade' : null;
      if (k && !v[k] && f.display) v[k] = String(f.display);
    }
    if (v.cidade) {
      const mc = v.cidade.match(/^(.*?)\s*[\/-]\s*([A-Z]{2})$/);
      if (mc) { v.cidade = mc[1]; v.uf = mc[2]; }
    }
    return v;
  }

  // ---------------------------------------------------------------- EXTRAÇÃO
  // Devolve:
  // { protocolo, codigo_atendimento, servico, usuario,
  //   tomador:{tipo,doc,nome,email,endereco:{cep,logradouro,numero,complemento,bairro,cidade,uf}},
  //   itens:[{selo,codigo,ato,data,emolumentos,iss,taxa_judiciaria,fundos,total}],   ← só atos registrados com selo
  //   pendentes:[{codigo,descricao,situacao}] }                      ← não vão para a nota
  async function extrair() {
    const m = location.pathname.match(RX_PROTOCOLO);
    if (!m) throw new Error('Abra a tela "Visualizar Serviço" de um protocolo.');
    const protocoloId = m[1];

    const P = await propsDaPagina();
    const proto = P.protocol.data;
    const servicoId = proto.service.id;
    const refs = proto.references || {};
    const user = (P.auth && P.auth.user) || {};

    const dados = {
      protocolo: refs.orderNumber ? String(refs.orderNumber) : '',
      codigo_atendimento: (proto.protocolInformation && proto.protocolInformation.code) || '',
      servico: (proto.service.processType && proto.service.processType.name) || '',
      usuario: user.full_name || [user.name, user.lastname].filter(Boolean).join(' '),
      tomador: { tipo: '', doc: '', nome: '', email: '',
                 endereco: { cep: '', logradouro: '', numero: '', complemento: '', bairro: '', cidade: '', uf: '' } },
      itens: [],
      pendentes: [],
      avisos: [],
    };

    // ---- apresentante (tomador)
    const grupo = (P.parts || []).find(g => /apresentante/i.test(g.roleName));
    const parte = grupo && grupo.items && grupo.items[0] && grupo.items[0].data;
    if (!parte) {
      dados.avisos.push('Protocolo sem apresentante.');
    } else {
      dados.tomador.nome = parte.profile.name || '';
      const pj = /jur[ií]dica/i.test((parte.profile.type && parte.profile.type.name) || '');
      dados.tomador.tipo = pj ? 'CNPJ' : 'CPF';
      if (grupo.items.length > 1) dados.avisos.push(`Há ${grupo.items.length} apresentantes; usei o primeiro.`);

      const base = `/api/process/${servicoId}/part/${parte.id}`;
      const docs = await api(base + '/documents');
      const itens = (docs && docs.items) || [];

      // CPF / CNPJ
      for (const it of itens) {
        const c = campos(it);
        if (c.numero_cnpj) { dados.tomador.tipo = 'CNPJ'; dados.tomador.doc = c.numero_cnpj; }
        else if (c.numero_cpf) { dados.tomador.tipo = 'CPF'; dados.tomador.doc = c.numero_cpf; }
        if (!dados.tomador.email && c.endereco_eletronico) dados.tomador.email = c.endereco_eletronico;
        if (dados.tomador.doc) break;
      }
      if (!dados.tomador.doc) {
        const cand = itens.find(it => /^(CPF|CNPJ)$/i.test(it.documentType.name) && it.currentDocument);
        if (cand) { dados.tomador.tipo = cand.documentType.name.toUpperCase(); dados.tomador.doc = cand.currentDocument.name; }
      }
      if (!dados.tomador.doc && !pj) {           // PF: o summary também traz o CPF
        try { const s = await api(base + '/summary'); dados.tomador.doc = s.cpf || ''; dados.tomador.email ||= s.email || ''; }
        catch (e) { /* sem summary */ }
      }
      if (!dados.tomador.doc) dados.avisos.push(`Apresentante sem ${dados.tomador.tipo} vinculado.`);

      // Endereço (residência para PF, sede para PJ)
      const docEnd = itens.find(it => /endere/i.test(it.documentType.name) && it.currentDocument) ||
                     itens.find(it => /endere/i.test(it.documentType.name));
      if (docEnd) {
        const c = campos(docEnd);
        let cidade = c.endereco_cidade || '', uf = '';
        const mc = cidade.match(/^(.*?)\s*[\/-]\s*([A-Z]{2})$/);
        if (mc) { cidade = mc[1]; uf = mc[2]; }
        Object.assign(dados.tomador.endereco, {
          cep: c.endereco_cep || '', logradouro: c.endereco_rua || '', numero: c.endereco_numero || '',
          complemento: c.endereco_complemento || '', bairro: c.endereco_bairro || '', cidade, uf,
        });
      }
      // Plano B: endereço cadastrado no perfil, mas não vinculado à parte neste ato
      // (ex.: "Declaração de endereço de domicílio" quando o ato pede outro tipo).
      if (!dados.tomador.endereco.logradouro) {
        try { Object.assign(dados.tomador.endereco, await enderecoDoPerfil(parte.profile.id)); }
        catch (e) { console.warn('[NFS-e] endereço do perfil:', e); }
      }
      if (!dados.tomador.endereco.logradouro) dados.avisos.push('Apresentante sem endereço cadastrado.');
    }

    // ---- atos (todas as páginas, incluindo atos anexos)
    const atos = [];
    for (let pag = 1, ult = 1; pag <= ult; pag++) {
      const r = await api(`/api/v2/protocols/${protocoloId}/processes?page=${pag}`);
      ult = r.last_page || 1;
      const juntar = lista => (lista || []).forEach(a => { atos.push(a); if (Array.isArray(a.children)) juntar(a.children); });
      juntar(r.data);
    }

    for (const a of atos) {
      const st = a.stamp || {};
      const ato = a.chosenAct || {};
      const desc = ato.name || (a.processType && a.processType.name) || '';
      const registrado = !!(a.registeredAt && st.number && /^registered/.test(st.state || ''));
      if (!registrado) {
        dados.pendentes.push({ codigo: a.code, descricao: (a.processType && a.processType.name) || desc,
                               situacao: st.state === 'waiting-selection' ? 'sem faixa/selo' : (st.state || 'não registrado') });
        continue;
      }
      const c = a.costs || {};
      const iss = c.cityTaxes && c.cityTaxes.ISS != null ? num(c.cityTaxes.ISS) : num(c.cityTaxesTotal);
      // Taxa judiciária e fundos vão separados: o emissor mostra cada um na nota e no comprovante
      const fundos = num(c.stateTaxesTotal) + num(c.complementaryTaxesTotal);
      dados.itens.push({
        selo: st.number,
        codigo: ato.actCode ? String(ato.actCode) : '',
        ato: desc,
        data: a.registeredAt || '',            // vira a data de competência da nota
        emolumentos: brl(num(c.emolument)),
        iss: brl(iss),
        taxa_judiciaria: brl(num(c.judicialFee)),
        fundos: brl(fundos),
        total: brl(num(c.totalFee)),
      });
    }
    return dados;
  }

  // ---------------------------------------------------------------- envio
  // Envia TODOS os selos do protocolo: o emissor ignora os já faturados e monta a nota só com os
  // novos (ou acrescenta ao rascunho aberto do mesmo protocolo).
  async function enviar(dados) {
    try {
      const { status, j } = await emissor('POST', '/api/rascunho', dados);
      if (status === 201 || status === 200) {
        fechar();
        if (!j.adicionados) aviso(`Nenhum selo novo; abrindo a nota #${j.nota_id}.`);
        GM_openInTab(cfg().url + j.url, { active: true });
      } else if (status === 401) {
        erro('Token recusado (inválido ou revogado). Gere outro no emissor em "Minha conta" e cole em "Configurar emissor NFS-e".');
      } else {
        erro(esc(j.erro || `Erro HTTP ${status}`));
      }
    } catch (e) { erro(esc(e.message)); }
  }

  // Quais selos já estão em alguma nota (para mostrar antes de enviar)
  // O emissor diz, por modalidade, se o cIndOp configurado exige o endereço do tomador.
  // Sem resposta, exige sempre (padrão atual: 100301 em todas as notas).
  let exigeEndereco = { presencial: true, remoto: true };
  async function situacao(selos) {
    if (!selos.length) return {};
    const { status, j } = await emissor('POST', '/api/selos', { selos });
    if (status !== 200) throw new Error(status === 401 ? 'Token recusado pelo emissor.' : (j.erro || `Erro HTTP ${status}`));
    if (j.exige_endereco) exigeEndereco = j.exige_endereco;
    return j.selos || {};
  }

  // ---------------------------------------------------------------- tela de conferência
  const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  let caixa;
  const fechar = () => { if (caixa) caixa.remove(); caixa = null; };
  const erro = h => { const d = caixa && caixa.querySelector('.nf-msg'); if (d) { d.innerHTML = h; d.style.display = 'block'; } else alert(h.replace(/<[^>]+>/g, '\n')); };
  const aviso = t => console.info('[NFS-e]', t);

  const CSS = `
.nf-fundo{position:fixed;inset:0;background:rgba(0,0,0,.35);z-index:99998}
.nf-jan{position:fixed;top:4vh;left:50%;transform:translateX(-50%);width:min(1040px,95vw);max-height:92vh;overflow:auto;
 background:#fff;z-index:99999;border-radius:8px;box-shadow:0 8px 30px rgba(0,0,0,.3);padding:16px;font:14px/1.4 Segoe UI,Arial,sans-serif;color:#1d2430}
.nf-jan h3{margin:0 0 10px;color:#1f4e79}.nf-jan h4{margin:14px 0 6px;color:#1f4e79;font-size:14px}
.nf-jan table{width:100%;border-collapse:collapse}
.nf-jan td,.nf-jan th{padding:3px 4px;border-bottom:1px solid #e3e6eb;text-align:left;font-size:13px}
.nf-jan label{font-size:12px;color:#5b6573}
.nf-jan input{width:100%;box-sizing:border-box;padding:4px 6px;border:1px solid #cfd4db;border-radius:4px;font:13px Segoe UI,Arial,sans-serif;color:#1d2430}
.nf-jan .v input{text-align:right}
.nf-jan select{width:100%;box-sizing:border-box;padding:4px 6px;border:1px solid #cfd4db;border-radius:4px;font:13px Segoe UI,Arial,sans-serif;color:#1d2430;background:#fff}
.nf-g0{grid-template-columns:360px}
.nf-g{display:grid;gap:8px;margin-bottom:8px}
.nf-g1{grid-template-columns:80px 170px 1fr 220px}.nf-g2{grid-template-columns:100px 1fr 80px 160px}.nf-g3{grid-template-columns:1fr 1fr 60px 200px}
.nf-b{padding:7px 14px;border-radius:6px;border:1px solid #1f4e79;background:#1f4e79;color:#fff;cursor:pointer;font:inherit}
.nf-b.s{background:#fff;color:#1f4e79}.nf-b[disabled]{opacity:.5;cursor:default}
.nf-msg{display:none;background:#fde4e4;color:#7a1414;padding:8px;border-radius:6px;margin:8px 0}
.nf-av{background:#fff4d6;color:#6b4b00;padding:8px;border-radius:6px;margin:8px 0;font-size:13px}
.nf-pend td{color:#7a8290}.nf-tot td{font-weight:600;border-bottom:none}
.nf-carr{padding:30px;text-align:center;color:#5b6573}`;

  function janela(html) {
    fechar();
    caixa = document.createElement('div');
    caixa.innerHTML = `<style>${CSS}</style><div class="nf-fundo"></div><div class="nf-jan">${html}</div>`;
    document.body.appendChild(caixa);
    caixa.querySelector('.nf-fundo').onclick = fechar;
  }

  async function abrir() {
    janela('<h3>Gerar NFS-e</h3><div class="nf-carr">Lendo apresentante e atos do protocolo…</div>');
    let d;
    try { d = await extrair(); }
    catch (e) {
      janela(`<h3>Gerar NFS-e</h3><div class="nf-msg" style="display:block">${esc(e.message || e)}</div>
        <p style="text-align:right"><button class="nf-b s" data-x>Fechar</button></p>`);
      caixa.querySelector('[data-x]').onclick = fechar;
      return;
    }
    // Selos que já estão em notas: vão para um quadro à parte e não entram nesta nota
    let sit = {}, avisoSit = '';
    try { sit = await situacao(d.itens.map(i => i.selo)); }
    catch (ex) { avisoSit = `Não consegui consultar os selos já faturados (${ex.message}). O emissor confere ao receber.`; }
    const jaFat = d.itens.filter(i => sit[i.selo]);
    d.itens = d.itens.filter(i => !sit[i.selo]);
    if (avisoSit) d.avisos.push(avisoSit);
    const rot = s => s.status === 'emitida' ? `NFS-e nº ${s.n_nfse || '?'}` : `nota #${s.nota_id} (${s.status})`;
    const t = d.tomador, e = t.endereco;
    const inp = (attr, v, ph = '') => `<input ${attr} value="${esc(v)}" placeholder="${esc(ph)}">`;

    janela(`
<h3>Gerar NFS-e — conferir antes de enviar</h3>
<div class="nf-msg"></div>
${d.avisos.length ? `<div class="nf-av">${d.avisos.map(esc).join('<br>')}</div>` : ''}
<div style="font-size:13px;color:#5b6573;margin-bottom:8px">${esc(d.servico)} · Atendimento ${esc(d.codigo_atendimento)}</div>
<h4>Atendimento</h4>
<div class="nf-g nf-g0">
 <label>Modalidade<select data-mod>
  <option value="presencial" selected>Presencial (balcão)</option>
  <option value="remoto">A distância (online / central / e-Notariado)</option>
 </select></label>
</div>
<p data-mod-aviso style="font-size:12px;color:#5b6573;margin:4px 0 8px"></p>
<h4>Tomador (apresentante)</h4>
<div class="nf-g nf-g1">
 <label>Tipo${inp('data-t="tipo"', t.tipo, 'CPF/CNPJ')}</label>
 <label>Documento${inp('data-t="doc"', t.doc)}</label>
 <label>Nome${inp('data-t="nome"', t.nome)}</label>
 <label>E-mail${inp('data-t="email"', t.email)}</label>
</div>
<div class="nf-g nf-g2">
 <label>CEP${inp('data-e="cep"', e.cep)}</label>
 <label>Logradouro${inp('data-e="logradouro"', e.logradouro)}</label>
 <label>Número${inp('data-e="numero"', e.numero)}</label>
 <label>Complemento${inp('data-e="complemento"', e.complemento)}</label>
</div>
<div class="nf-g nf-g3">
 <label>Bairro${inp('data-e="bairro"', e.bairro)}</label>
 <label>Cidade${inp('data-e="cidade"', e.cidade)}</label>
 <label>UF${inp('data-e="uf"', e.uf)}</label>
 <label>Protocolo${inp('data-p', d.protocolo)}</label>
</div>
${jaFat.length ? `<h4>Já faturados (não entram nesta nota)</h4>
<table class="nf-pend"><tbody>${jaFat.map(i => `<tr><td style="width:200px">${esc(i.selo)}</td><td>${esc(i.ato)}</td>
<td style="width:110px;text-align:right">R$ ${esc(i.total)}</td><td style="width:200px"><a href="${esc(cfg().url)}/nota/${sit[i.selo].nota_id}"
target="_blank">${esc(rot(sit[i.selo]))}</a></td></tr>`).join('')}</tbody></table>` : ''}
<h4>Atos novos (vão para a nota)</h4>
<table><thead><tr><th>Selo</th><th style="width:60px">Código</th><th>Ato</th><th>Emol.</th><th>ISS</th><th>Taxa jud.</th><th>Fundos</th><th>Total</th><th></th></tr></thead>
<tbody data-itens></tbody><tfoot><tr class="nf-tot"><td colspan="3" style="text-align:right">Totais</td>
<td data-s="emolumentos"></td><td data-s="iss"></td><td data-s="taxa_judiciaria"></td><td data-s="fundos"></td><td data-s="total"></td><td></td></tr></tfoot></table>
<p><button class="nf-b s" data-add>+ item</button></p>
${d.pendentes.length ? `<h4>Ainda não registrados (fora da nota)</h4>
<table class="nf-pend"><tbody>${d.pendentes.map(p => `<tr><td style="width:190px">${esc(p.codigo)}</td><td>${esc(p.descricao)}</td><td style="width:140px">${esc(p.situacao)}</td></tr>`).join('')}</tbody></table>` : ''}
<p style="display:flex;gap:8px;justify-content:flex-end;margin-top:14px"><button class="nf-b s" data-x>Cancelar</button>
<button class="nf-b" data-ok>Criar rascunho no emissor</button></p>
<p style="font-size:12px;color:#5b6573">Nada é emitido aqui: o rascunho abre no emissor para conferência e emissão.</p>`);

    const tb = caixa.querySelector('[data-itens]');
    const somar = () => {
      ['emolumentos', 'iss', 'taxa_judiciaria', 'fundos', 'total'].forEach(k => {
        let s = 0; tb.querySelectorAll(`[data-k="${k}"]`).forEach(i => { s += num(i.value); });
        caixa.querySelector(`[data-s="${k}"]`).textContent = 'R$ ' + brl(s);
      });
      caixa.querySelector('[data-ok]').disabled = !tb.querySelector('tr');
    };
    const linha = (i = {}) => {
      const tr = document.createElement('tr');
      tr.innerHTML =
        `<td style="width:200px"><input data-k="selo" value="${esc(i.selo)}"></td>` +
        `<td><input data-k="codigo" value="${esc(i.codigo)}"></td>` +
        `<td><input data-k="ato" value="${esc(i.ato)}" title="${esc(i.ato)}"><input type="hidden" data-k="data" value="${esc(i.data)}"></td>` +
        ['emolumentos', 'iss', 'taxa_judiciaria', 'fundos', 'total'].map(k => `<td class="v" style="width:76px"><input data-k="${k}" value="${esc(i[k])}"></td>`).join('') +
        '<td><button class="nf-b s" title="remover">×</button></td>';
      tr.querySelector('button').onclick = () => { tr.remove(); somar(); };
      tr.querySelectorAll('.v input').forEach(x => { x.oninput = somar; });
      tb.appendChild(tr);
    };
    d.itens.forEach(linha);
    if (!d.itens.length) {
      tb.innerHTML = '';
      erro(jaFat.length ? 'Todos os selos deste protocolo já foram faturados.'
                        : 'Nenhum ato registrado com selo neste protocolo. Registre os atos antes de gerar a nota.');
    }
    somar();
    caixa.querySelector('[data-add]').onclick = () => { linha(); somar(); };
    const avisoMod = () => {
      const m = caixa.querySelector('[data-mod]').value;
      caixa.querySelector('[data-mod-aviso]').textContent = exigeEndereco[m]
        ? 'Obrigatório: CPF/CNPJ, nome e endereço completo do tomador (CEP, logradouro, bairro, cidade e UF; sem número vai S/N).'
        : 'Endereço do tomador opcional nesta modalidade.';
    };
    caixa.querySelector('[data-mod]').onchange = avisoMod;
    avisoMod();
    caixa.querySelector('[data-x]').onclick = fechar;
    caixa.querySelector('[data-ok]').onclick = () => {
      const tom = { endereco: {} };
      caixa.querySelectorAll('[data-t]').forEach(i => { tom[i.dataset.t] = i.value.trim(); });
      caixa.querySelectorAll('[data-e]').forEach(i => { tom.endereco[i.dataset.e] = i.value.trim(); });
      const itens = [...tb.querySelectorAll('tr')].map(tr => {
        const o = {}; tr.querySelectorAll('[data-k]').forEach(i => { o[i.dataset.k] = i.value.trim(); }); return o;
      }).filter(o => o.selo);
      if (!itens.length) { erro('Nenhum item com selo para enviar.'); return; }
      const modalidade = caixa.querySelector('[data-mod]').value;
      if (exigeEndereco[modalidade]) {
        // Número vazio não bloqueia: o emissor preenche S/N
        const e = tom.endereco, falta = ['cep', 'logradouro', 'bairro', 'cidade', 'uf'].filter(k => !e[k]);
        if (!tom.doc) falta.unshift('CPF/CNPJ');
        if (!tom.nome) falta.unshift('nome');
        if (falta.length) { erro('A NFS-e exige tomador identificado com endereço completo. Falta: ' +
                                 falta.join(', ') + '.'); return; }
      }
      enviar({ protocolo: caixa.querySelector('[data-p]').value.trim(), codigo_atendimento: d.codigo_atendimento,
               servico: d.servico, usuario: d.usuario, modalidade, tomador: tom, itens });
    };
  }

  // ---------------------------------------------------------------- botão
  // Só aparece na tela "Visualizar Serviço" (/admin/manager/v2/protocol/{id}).
  function botao() {
    const b = document.getElementById('nf-botao');
    const naTela = RX_PROTOCOLO.test(location.pathname);
    if (!naTela) { if (b) b.remove(); return; }
    if (b) return;
    const nb = document.createElement('button');
    nb.id = 'nf-botao'; nb.textContent = 'Gerar NFS-e';
    Object.assign(nb.style, { position: 'fixed', right: '18px', bottom: '140px', zIndex: 99990, padding: '9px 16px',
      background: '#1f4e79', color: '#fff', border: 'none', borderRadius: '20px', cursor: 'pointer',
      boxShadow: '0 2px 8px rgba(0,0,0,.25)', font: '600 13px Segoe UI,Arial,sans-serif' });
    nb.onclick = abrir;
    document.body.appendChild(nb);
  }
  // NoCartório é SPA (Inertia): confere a rota após navegações internas
  botao();
  new MutationObserver(botao).observe(document.body, { childList: true });
  setInterval(botao, 1000);
})();