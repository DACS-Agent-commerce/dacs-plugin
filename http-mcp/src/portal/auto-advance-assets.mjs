// The default entry stays byte-for-byte unchanged. Enabled purchase pages use
// an entry with narrowly checked hooks into that same renderer and wallet.
export function autoAdvancePortalPage(page){
  const entry='/portal/assets/portal.js',script=`<script type="module" src="${entry}"></script>`;
  if(page.split(entry).length!==2||page.split(script).length!==2)throw new Error('portal auto-advance entry drift');
  return page.replace(entry,'/portal/assets/auto-portal.js');
}
export function autoAdvancePortalSource(source){
  const replace=(old,next)=>{
    if(source.split(old).length!==2)throw new Error('portal auto-advance hook drift');
    source=source.replace(old,next);
  };
  replace("const $ = (id)","import { createPurchaseAutoAdvance, createPurchaseWalletIdle } from './purchase-auto-advance.mjs';\nlet purchaseAuto=null,purchaseIdle=null;\nconst $ = (id)");
  replace("const data = await response.json().catch(() => ({}));", "let data;try{data=await response.json();}catch(error){throw Object.assign(error,{indeterminate:true});}");
  replace("{ code: data.error }","{ code: data.error, status: response.status }");
  replace("const response = await fetch(path,", "let response;\n  try { response = await fetch(path,");
  replace("credentials: 'same-origin' });", "credentials: 'same-origin', signal: AbortSignal.timeout(10000) }); } catch(error) { throw Object.assign(error,{indeterminate:true}); }");
  replace("{ txHash: hash === 'unknown' ? null : hash }", "{ txHash: hash === 'unknown' ? null : hash, code:'outcome_unknown' }");
  replace("if (busy) return;", "if (busy||purchaseAuto?.disposed) return;");
  replace("button.addEventListener('click', locked(fn));", "button.addEventListener('click', ()=>purchaseAuto?.blocks(button)?undefined:locked(fn)());");
  // After pagehide no wallet call is made. Each step's first request is
  // claimed right before the call, and a claim refuses after teardown; every
  // signature, including the later ones of a step, also checks here. A
  // signature that returns after teardown is dropped: nothing is submitted.
  replace("  const res = await provider.request({ method: 'sign', params: [message], ...(embedded && effect && { effect }) });", "  purchaseAuto?.live();\n$&\n  purchaseAuto?.live();");
  replace("for (const b of document.querySelectorAll(LOCKABLE)) b.disabled = false;", "for (const b of document.querySelectorAll(LOCKABLE)) b.disabled = purchaseAuto?.blocks(b)===true;");
  // An action that waited for a read during teardown does not start.
  replace("    const all = [...document.querySelectorAll(LOCKABLE)];", "    await purchaseAuto?.pause();\n    if(purchaseAuto?.disposed)return;\n    const all = [...document.querySelectorAll(LOCKABLE)];");
  replace("      await fn();\n    } catch (error) {\n      log(error.message, 'bad');\n      if (typeof error?.bootstrapCode === 'string' && error.bootstrapCode) log(`Bootstrap code: ${sellerTextLine(error.bootstrapCode)}`, 'bad');\n      await onClickError?.(error);", "      await fn();\n    } catch (error) {\n      const recovered=Boolean(purchaseAuto?.recover(error));\n      if(!recovered||error.outcomeUnknown)log(error.message, 'bad');\n      if (typeof error?.bootstrapCode === 'string' && error.bootstrapCode) log(`Bootstrap code: ${sellerTextLine(error.bootstrapCode)}`, 'bad');\n      if(!recovered)await onClickError?.(error);");
  replace("      busy = false;\n      // Re-enable", "      busy = false;\n      purchaseAuto?.resume();\n      // Re-enable");
  replace("    await embedded.ready;", "    await embedded.ready;\n    if(!embedded.getPublicState().locked)purchaseIdle?.unlocked();");
  replace("  provider = embeddedProvider;", "  if(purchaseIdle?.unlocked()===false)return;\n  provider = embeddedProvider;");
  const start=source.indexOf('async function purchaseFlow(id)'),end=source.indexOf('// ---------------- identity add/remove');
  if(start<0||end<start)throw new Error('portal purchase flow drift');
  let purchase=source.slice(start,end);
  source=source.slice(0,start)+'AUTO_PURCHASE_FLOW'+source.slice(end);
  const edit=(old,next)=>{
    if(purchase.split(old).length!==2)throw new Error('portal purchase auto-advance hook drift');
    purchase=purchase.replace(old,next);
  };
  // Each signature step is journaled in this tab before the wallet is asked;
  // a journaled step stays readback-only (purchaseAuto.readbackOnly).
  const once=kind=>`if(!purchaseAuto.claim('${kind}'))throw Object.assign(new Error('This wallet request was already made in this tab. It stays readback-only.'),{code:'outcome_unknown'});\n`;
  // The plan presentation (with its app-session authorization) and the
  // Agreement signature are separate steps with their own claims: a plan
  // saved after a 202 still lets this tab ask for the Agreement signature.
  edit("    await check();\n    sameWallet();", "    await check();\n    if(step==='identity'){"+once('agreement-plan-presentation')+"    }\n    if(step==='agreement'&&message===request.agreementMessage){"+once('agreement-signature')+"    }\n    if(step==='bundle'){"+once('bundle')+"    }\n    sameWallet();");
  edit("        const next = await askPayment('handoff');", "        purchaseAuto.live();\n$&");
  edit("        await check();\n        sameWallet();", "        await purchaseAuto.claimApproval(check);\n        sameWallet();");
  edit("const approval = () => (current &&", "const approval = () => (!purchaseAuto.disposed && current &&");
  edit("      return active && (view.expiresAt", "      return active && !purchaseAuto.disposed && (view.expiresAt");
  edit("        const post = async (signature) => {", "$&\n          purchaseAuto.live();");
  // The broker session lives only in this page's memory. After a reload the
  // standalone CREATE authenticates through the broker's own flow first. The
  // CREATE is claimed in this tab only when the broker hands it to the wallet:
  // a failure before that (no session, a refused or lost claim) asks nothing
  // and claims nothing, and a refused claim needs a new session. Like every
  // signing action it is not offered on a notSaved view.
  edit("  const token = fragment.get('t')", "  let agreementBrokerSession=false;\n  const canApproveCreate=(v)=>Boolean(v&&offlineAgreementBroker&&v.status==='agreement_pending'&&!v.evidence?.outcomeUnknown&&!v.evidence?.protocol?.notSaved&&!purchaseAuto.asked('create')&&v.autoAdvance?.requiresSignature===false&&v.evidence?.protocol?.stage==='agreement-signing'&&v.delivery?.state==='issued'&&v.writesSuspended!==true&&v.writesStopped!==true&&v.agreementSignatureSaved!==false&&!purchaseAuto.disposed);\n  async function approveCreate(sameWallet,ready=()=>!purchaseAuto.disposed&&lastView?.writesSuspended!==true&&lastView?.writesStopped!==true){\n    if(purchaseAuto.asked('create'))throw Object.assign(new Error('This CREATE remains readback-only.'),{code:'outcome_unknown'});\n    if(!ready())throw new Error('This order request is no longer ready to approve.');\n    let handed=false;\n    const wallet={request:request=>{sameWallet();if(!ready())throw new Error('This order request is no longer ready to approve.');handed=true;"+once('create')+"return provider.request(request);}};\n    try{await offlineAgreementBroker.approveOne(wallet);}\n    catch(error){if(!handed){if(error.code)agreementBrokerSession=false;throw error;}if(!error.code&&!error.status)error.indeterminate=true;throw error;}\n  }\n  const token = fragment.get('t')");
  edit("      await offlineAgreementBroker.approveOne(brokerWallet(sameWallet));", "      await approveCreate(sameWallet);");
  edit("        await offlineAgreementBroker.authenticate({ address, sign: brokerSign(sameWallet) });", "$&\n        agreementBrokerSession=true;");
  // A broker session that completes after teardown submits no Agreement.
  edit("    let next = await api(`/portal/api/purchase/${id}/agreement/sign`,", "    purchaseAuto.live();\n    let next = await api(`/portal/api/purchase/${id}/agreement/sign`,");
  edit("      nodes.push(recheckAction());", "      if(canApproveCreate(view))nodes.push(action('Approve Agreement CREATE',async()=>{if(!canApproveCreate(lastView)){if(lastView)render(lastView);return;}needWallet({writes:'payment'});needPaymentNetwork(t);needBoundWallet(t);const latest=await api(`/portal/api/purchase/${id}/view`,{token});purchaseAuto.live();if(!canApproveCreate(latest)){render(latest);return;}const sameWallet=sameSigner(t,true);if(!agreementBrokerSession){log('Authenticate this exact Agreement browser session with your linked wallet. Payment remains held.');await offlineAgreementBroker.authenticate({address,sign:brokerSign(sameWallet)});agreementBrokerSession=true;}if(!canApproveCreate(lastView))throw new Error('This order request is no longer ready to approve.');await approveCreate(sameWallet,()=>canApproveCreate(lastView));render(await recheckUntilSettled());}));\n      nodes.push(recheckAction());");
  edit("  const render = (view) => {", "  const render = (view) => {\n    if(purchaseAuto.disposed)return;\n    purchaseAuto.observe(view);");
  edit("    if (view.status === 'agreement_pending') {", "    if(!keptPayment&&purchaseAuto.readbackOnly(view)){\n      nodes.push(el('p',{},purchaseAuto.signatureAsked(view)?'This tab holds the signature request. It will not be requested again; checking whether it was recorded.':'Checking payment readback. The purchase stays held meanwhile, and the payment will not be given out again. No approval or transfer will be repeated.'),view.verification?.outcome==='hash_required'?el('p',{},'The server needs the transaction hash. With the wallet of this purchase connected, this page reports the payment\\'s transaction hash to the server once it knows it. verify_deal only reads the saved purchase and cannot save a new hash. Recovery remains readback-only.'):null,resumable?null:recheckAction());\n    } else if (view.status === 'agreement_pending') {");
  edit("if (!ev.protocol?.notSaved && (!agreementOnly || ['identity', 'agreement-signing'].includes(ev.protocol.stage)))", "if (!ev.protocol?.notSaved && view.autoAdvance?.requiresSignature===true)");
  edit("ev.protocol?.stage === 'awaiting-countersignature' && !ev.protocol.notSaved && !ev.protocol.bundle?.counterSigned ? action", "purchaseAuto.signatureAsked(view) ? el('p',{},'This tab already asked your wallet to counter-sign. It will not be requested again; checking whether it was recorded.') : ev.protocol?.stage === 'awaiting-countersignature' && !ev.protocol.notSaved && !ev.protocol.bundle?.counterSigned && view.autoAdvance?.requiresSignature!==false ? action");
  const pollStart=purchase.indexOf('  async function recheckUntilSettled() {'),pollEnd=purchase.indexOf('  const recheckAction =',pollStart);
  if(pollStart<0||pollEnd<pollStart)throw new Error('portal recheck helper drift');
  // A check that ends after teardown, or finds the page closed, renders
  // nothing and makes no fallback /view read. A click on a purchase paused by a
  // stop, or held after a restart with a claimed request, resumes it; every other check, and every automatic one, only reads. A
  // refused resume reads the purchase like a refused check. After a stop the
  // click itself reads it, and closed buyer access is not asked again.
  purchase=purchase.slice(0,pollStart)+'  async function recheckUntilSettled(){\n    const paused=writesSuspended,resume=explicitRecheck&&(paused||heldRequest());explicitRecheck=false;\n    const next=resume?await recheckPurchase(id,token,{resume,resumeSuspensionId:lastSuspensionId,onPending:()=>purchaseAuto.live()}).catch(async error=>{\n      if(error.code!=="buyer_access_closed"&&!STOP_REFUSALS.has(error.code)){const view=await api(`/portal/api/purchase/${id}/view`,{token}).catch(()=>null);purchaseAuto.live();if(view)render(view);}\n      throw error;\n    }):await purchaseAuto.check();\n    purchaseAuto.live();return resume&&paused&&next?.poll?.pending?{...next,writesSuspended:true,resumePending:true}:next ?? await api(`/portal/api/purchase/${id}/view`,{token});\n  }\n'+purchase.slice(pollEnd);
  edit("        requireSameWallet(asked, askedAddress, view.terms.buyer.wallet, view.terms);", "        purchaseAuto.live();\n$&");
  edit("      txHash = await walletSend(view.payload, { effect: { operationId: id, purpose: 'payment', approvalRefresh, ...timed }, beforeAsk() { needAgreementTime(view); walletAsked = true; } });", "      txHash = await walletSend(view.payload, { effect: { operationId: id, purpose: 'payment', approvalRefresh, ...timed }, beforeAsk() { needAgreementTime(view); if(!purchaseAuto.markWrite())throw Object.assign(new Error('This payment remains readback-only.'),{code:'outcome_unknown',notAsked:true}); walletAsked=true; } });\n      purchaseAuto.rememberHash(txHash);");
  // A page closed before the payment request asked the wallet nothing, so it
  // reports nothing. A result from a wallet already asked is still reported,
  // whatever its error code: the page tracks the call itself.
  edit("    } catch (error) {\n      if (held && !walletAsked) return keepUnasked(view, held, askedAddress);\n      const reported =", "    } catch (error) {\n      if (held && !walletAsked) return keepUnasked(view, held, askedAddress);\n      if(!walletAsked&&error.code==='page_closed')throw error;\n      purchaseAuto.rememberHash(error.txHash);\n      if(!error.code)error.indeterminate=true;\n      const reported =");
  edit("event.storageArea === localStorage)) render(lastView);", "event.storageArea === localStorage)) purchaseAuto.redraw(()=>render(lastView));");
  // A refused check that ends the automatic ones leaves one Re-check on every view, added where the view has none.
  // Closed buyer access shows main's refusal text with only a manual Re-check.
  // A read refused because the purchase is paused shows the saved state, with its click.
  edit("\n  render(await api(`/portal/api/purchase/${id}/view`, { token }));\n  onConnected =", "\n  purchaseIdle=createPurchaseWalletIdle({wallet:()=>embedded});\n  if(embedded?.getPublicState().locked===false)purchaseIdle.unlocked();\n  purchaseAuto=createPurchaseAutoAdvance({read:(txHash)=>api(`/portal/api/purchase/${id}/auto/recheck`,{token,...(txHash?{txHash}:{})}).catch(error=>{endProof(error);if(error.code!=='writes_suspended')throw error;return api(`/portal/api/purchase/${id}/view`,{token});}),render,notice:log,end:final=>purchaseIdle.end(final),lock:(ended)=>{if(ended){for(const p of $('flow').querySelectorAll('p[role=\"status\"]'))if(p.textContent==='Your Agreement signature is saved, the seller has not answered yet, and nothing was paid. This page checks automatically; you can also use “Re-check DACS steps”.')p.textContent='Your Agreement signature is saved, the seller has not answered yet, and nothing was paid; use “Re-check DACS steps” to check again.';if(!$('flow').querySelector('[id=\"dacs-recheck\"]'))$('flow').append(recheckAction());}for(const b of document.querySelectorAll(LOCKABLE))b.disabled=busy||purchaseAuto.blocks(b);},refusal:error=>flow(el('p',{class:'bad'},error.message),recheckAction()),storage:sessionStorage,key:`dacs:auto:${id}`});\n  window.addEventListener('pagehide',()=>{purchaseAuto.destroy();purchaseIdle.destroy();},{once:true});\n  try { render(await api(`/portal/api/purchase/${id}/view`,{token})); }\n  catch(error){if(!purchaseAuto.recover(error))throw error;}\n  onConnected =");
  return source.replace('AUTO_PURCHASE_FLOW',purchase);
}
