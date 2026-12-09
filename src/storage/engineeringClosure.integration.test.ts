import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pool } from '../db/connection.js';
import { getStateStore } from '../services/StateStore.js';
import { getHotelSearchSessionService } from '../services/hotelSearchSessionService.js';
import { getRestaurantSearchSessionService } from '../services/restaurantSearchSessionService.js';
import { getExcursionSearchSessionService } from '../services/excursionSearchSessionService.js';
import { ActiveConversationStateLoader } from '../orchestration/ActiveConversationStateLoader.js';
import { ConversationControlPlane, initConversationControlPlane } from '../orchestration/ConversationControlPlane.js';
import { createInboundConversationEvent } from '../orchestration/CanonicalConversationEvent.js';
import { normalizeInboundMessage } from '../utils/messageNormalizer.js';
import { Orchestrator, type OrchestrationResult } from '../orchestration/Orchestrator.js';
import {
  createConversationMessageService,
  createProductionWorkflowExecutorRegistry,
  processNormalizedInboundMessage,
} from '../services/ConversationMessageService.js';
import { CanonicalMessageProcessor } from '../services/CanonicalMessageProcessor.js';
import { getHotelSearchFlowService } from '../services/HotelSearchFlowService.js';
import { getRestaurantSearchFlowService } from '../services/RestaurantSearchFlowService.js';
import { getTwilioOutboundService } from '../services/twilioOutboundService.js';
import { initProfileService, ProfileService } from '../services/profileService.js';
import { initProfileGate } from '../services/profileGate.js';
import { PostgresTravellerMemoryRepository } from './travellerMemoryRepository.js';
import { relevantMemories } from '../orchestration/TravellerMemory.js';
import { WorkflowExecutorRegistry } from '../orchestration/WorkflowExecutorRegistry.js';
import { integrationSafetyErrors } from '../../scripts/integration-safety.js';
import { setWorkflowLifecycleFixture } from '../tests/fixtures/workflowLifecycle.js';

// Real production repositories, cache and lifecycle methods; faults injected
// only at the targeted write/resume boundary. Never call a provider or outbound.
const phone = '+94770000871';
const user = `whatsapp:${phone}`;
const factoryPhones = ['+94770000872', '+94770000873', '+94770000874'] as const;
const factoryUsers = factoryPhones.map((value) => `whatsapp:${value}`);
const cache = getStateStore();
const hotel = getHotelSearchSessionService();
const restaurant = getRestaurantSearchSessionService();
const excursion = getExcursionSearchSessionService();
const loader = new ActiveConversationStateLoader();
const control = new ConversationControlPlane();
let fixtureReady = false;
async function cleanup() {
  for (const currentUser of [user, ...factoryUsers]) {
    for (const key of ['hotel-search:', 'restaurant-search:', 'excursion-search:']) await cache.deleteKey(key + currentUser);
    for (const table of ['journey_inbound_events','journey_event_checkpoints','journey_workflow_transitions']) {
      await pool.query(`DELETE FROM ${table} WHERE user_key=$1`, [currentUser]);
    }
  }
  await pool.query('DELETE FROM users WHERE phone_number=$1', [phone]);
  for (const factoryPhone of factoryPhones) await pool.query('DELETE FROM users WHERE phone_number=$1', [factoryPhone]);
}
beforeAll(async () => {
  // Additional hard guard: these destructive fixture cleanups must never use
  // the application database or the runtime's Redis instance. The launcher
  // already requires these values; repeat the invariant here so an individual
  // Vitest invocation cannot accidentally target the application defaults.
  expect(integrationSafetyErrors(process.env)).toEqual([]);
  expect((await pool.query('SELECT current_database() AS db')).rows[0].db).toMatch(/_test$/i);
  await cache.connect(); expect(cache.isConnected()).toBe(true);
  fixtureReady = true;
});
beforeEach(async () => {
  await cleanup();
  await pool.query('INSERT INTO users(phone_number,phone_hash) VALUES($1,$2)', [phone,'engineering-closure-fixture']);
  for (const factoryPhone of factoryPhones) {
    await pool.query('INSERT INTO users(phone_number,phone_hash) VALUES($1,$2)', [factoryPhone,`factory-${factoryPhone}`]);
  }
  await hotel.saveAwaitingPreferences(user, { location:'Galle', guests:2 });
});
afterEach(() => { vi.restoreAllMocks(); initConversationControlPlane(); initProfileService(); initProfileGate(); });
afterAll(async () => { if (fixtureReady) await cleanup(); await cache.disconnect(); await pool.end(); });
async function switchPlan(flow: 'restaurant'|'excursion') {
  return { decision: { action:'switch_flow', targetFlow:flow,
    sessionPatch: { collectedFields:flow==='restaurant'?{location:'Colombo'}:{destination:'Kandy'} } },
    context:{ activeSession:await loader.load(user) } } as OrchestrationResult;
}
describe('engineering closure real persistence', () => {
  it.each(['hotel','restaurant'] as const)('normalizes %s preferences and searches only after explicit CORE authorization',async flow=>{
    initProfileService({getProfile:async()=>({userId:user,form:{preferredName:'Fixture'},createdAt:new Date(),updatedAt:new Date()})} as any);
    initProfileGate({check:async()=>({complete:true})} as any);
    const sessions=flow==='hotel'?hotel:restaurant;
    if(flow==='restaurant') await setWorkflowLifecycleFixture(hotel, user, 'paused');
    await sessions.saveAwaitingPreferences(user,{location:'Kandy',guests:2,...(flow==='hotel'?{checkinDate:'2026-12-10',checkoutDate:'2026-12-12'}:{})});
    initConversationControlPlane(new ConversationControlPlane({interpretingOrchestrator:new Orchestrator({llmInterpreter:{interpret:async(_p,ctx)=>{
      const intent=flow==='hotel'?'hotel_search':'restaurant_search';
      const updating=ctx.message.text==='Pool please';
      const fields={...(ctx.activeSession?.collectedFields??{}),...(updating?{additionalPreferences:'Pool'}:{})};
      const source=ctx.activeSession?{workflow:flow,id:ctx.activeSession.id!,expectedRevision:ctx.activeSession.revision!,
        expectedLifecycleStatus:ctx.activeSession.lifecycleStatus??'active'}:null;
      const structuredOperation=updating&&ctx.activeSession?{action:'workflow_transition' as const,operation:'update' as const,intent,
        source,target:{...source},criteria:fields}:undefined;
      return {role:updating?'change_existing_criteria':'new_intent',intent,confidence:.99,
        entities:updating?{additionalPreferences:'Pool'}:{},suggestedAction:updating?'none':'execute_tool',
        taskTransition:updating?'continue':'none',...(structuredOperation?{structuredOperation}:{}),
        proposedAction:{name:updating?'none':'search',arguments:{}},responseText:'Understood.'};
    }}})}));
    const service=flow==='hotel'?getHotelSearchFlowService():getRestaurantSearchFlowService();
    const search=vi.spyOn(service,'handleBrowseSearch').mockResolvedValue({status:'provider_not_connected',criteria:{location:'Kandy'},reply:'Synthetic no results'} as any);
    const outbound=getTwilioOutboundService();
    vi.spyOn(outbound,'isConfigured').mockReturnValue(false);
    vi.spyOn(outbound,'sendWhatsAppMessages').mockResolvedValue(false);
    const sent=vi.spyOn(outbound,'sendWhatsAppReply').mockResolvedValue(false);
    const send=(id:string,body:string)=>processNormalizedInboundMessage(normalizeInboundMessage({MessageSid:id,From:user,To:'whatsapp:+15550000000',Body:body}),id);
    await send('normalization','Pool please');
    expect(search).not.toHaveBeenCalled();
    await cache.deleteKey(`${flow}-search:${user}`);
    expect((await sessions.getAuthoritative(user))?.criteria.additionalPreferences).toBe('Pool');
    await send('authorization','Show me options.');
    await vi.waitFor(()=>expect(search).toHaveBeenCalledOnce());
    expect(search.mock.calls[0][0]).toMatchObject({location:'Kandy',additionalPreferences:'Pool'});
    // An unconfigured outbound uses the awaited inline search path, not a
    // background WhatsApp task. No delivery should be attempted.
    expect(sent).not.toHaveBeenCalled();
    expect((await pool.query(`SELECT m.content->>'text' AS text FROM messages m JOIN users u ON u.user_id=m.user_id WHERE u.phone_number=$1 AND m.role='user'`,[phone])).rows.map(r=>r.text)).toContain('Pool please');
  });
  it.each([
    ['I want to book an excursion.', 'switch', {}],
    ["Let's continue the excursion booking.", 'resume', {}],
    ["Let's continue the excursion booking in Galle.", 'resume', {destination:'Galle'}],
  ] as const)('rejects event-less switch/resume proposals: %s',async(text,taskTransition,entities)=>{
    await excursion.saveAwaitingPreferences(user,{destination:'Kandy',additionalPreferences:'Historical excursion preference'});
    await setWorkflowLifecycleFixture(excursion, user, 'paused');
    await hotel.saveAwaitingPreferences(user,{location:'Colombo',additionalPreferences:'Private hotel preference',guests:4});
    const saved=(await excursion.getAuthoritative(user))!;
    const state=await loader.loadWithPaused(user);
    const plan=await new Orchestrator({llmInterpreter:{interpret:async()=>({role:'new_intent',intent:'excursion_search',confidence:.99,entities:{...entities},taskTransition,
      suggestedAction:'none',proposedAction:{name:'none',arguments:{}},responseText:'Your excursion request is ready.'})}}).plan({
        inboundMessage:normalizeInboundMessage({MessageSid:'resume-semantics',From:user,To:'whatsapp:+15550000000',Body:text}),text,profileComplete:true,...state});
    expect(plan.decision.action).toBe('switch_flow');
    expect(plan.decision.transitionMode).toBe(taskTransition==='resume'?'resume':undefined);
    const executor=new WorkflowExecutorRegistry<undefined>();const provider=vi.fn();executor.register('excursion',provider);
    await executor.execute(plan,undefined);expect(provider).not.toHaveBeenCalled();
    await expect(control.transitionToDraftForEventlessCompatibility(user,plan,text,{event:undefined}))
      .rejects.toMatchObject({code:'INVALID_WORKFLOW_OUTPUT'});
    const actual=(await excursion.getAuthoritative(user))!;
    expect(actual).toMatchObject({id:saved.id,revision:saved.revision,lifecycleStatus:'paused',criteria:saved.criteria});
    expect((await hotel.getAuthoritative(user))?.lifecycleStatus).toBe('active');
    expect((await loader.load(user))?.flow).toBe('hotel');
    expect((await pool.query('SELECT count(*)::int AS n FROM traveller_memories tm JOIN users u ON u.user_id=tm.user_id WHERE u.phone_number=$1',[phone])).rows[0].n).toBe(0);
  });
  it('preserves explicit revision-checked profile updates separately from historical memory proposals',async()=>{
    const profiles=new ProfileService();
    const form={fullName:'Fixture Traveller',preferredName:'Fixture',email:'fixture@example.test',phone,
      preferredLanguage:'en',nationality:'Sri Lankan',countryOfResidence:'Sri Lanka',dateOfBirth:'1990-01-01',
      preferredCurrency:'USD',travelStyle:'Relaxation',consent:true};
    const first=await profiles.saveProfile(user,form,0);
    await profiles.saveProfile(user,{...form,preferredName:'Updated',dietaryRestrictions:'vegetarian'},first.revision);
    expect((await new ProfileService().getProfile(user))?.form).toMatchObject({preferredName:'Updated',dietaryRestrictions:'vegetarian'});
    await expect(profiles.saveProfile(user,form,first.revision)).rejects.toMatchObject({status:'conflict'});
    expect((await pool.query('SELECT count(*)::int AS n FROM traveller_memories tm JOIN users u ON u.user_id=tm.user_id WHERE u.phone_number=$1',[phone])).rows[0].n).toBe(0);
    const memories=new PostgresTravellerMemoryRepository();
    await memories.saveCandidates(user,'historical-fixture',[{key:'preference',value:'quiet',scope:'profile',confidence:.99,explicit:true}]);
    const facts=await memories.findForContext(user);
    expect(facts).toHaveLength(1);expect(facts[0].status).toBe('proposed');
    expect(relevantMemories(facts,'hotel')).toEqual([]);
    expect(await memories.confirmPending(user)).toBe(0);
    expect((await memories.findForContext(user))[0].status).toBe('proposed');
    expect((await profiles.getProfile(user))?.form.dietaryRestrictions).toBe('vegetarian');
  });
  it('rejects a delayed authorized hotel result after a canonical restaurant switch with real persistence',async () => {
    await hotel.saveAwaitingPreferences(user,{location:'Galle',checkinDate:'2026-12-10',checkoutDate:'2026-12-12',guests:2});
    initProfileService({getProfile:async()=>({userId:user,form:{preferredName:'Fixture'},createdAt:new Date(),updatedAt:new Date()})} as any);
    initProfileGate({check:async()=>({complete:true})} as any);
    initConversationControlPlane(new ConversationControlPlane({interpretingOrchestrator:new Orchestrator({llmInterpreter:{interpret:async(_prompt,ctx)=>ctx.message.text.includes('restaurants')
      ? {role:'new_intent',intent:'restaurant_search',entities:{location:'Colombo'},confidence:.99,taskTransition:'switch',suggestedAction:'none',proposedAction:{name:'none',arguments:{}},responseText:'Restaurants in Colombo.',
        structuredOperation:{action:'workflow_transition',operation:'switch',intent:'restaurant_search',
          source:{workflow:'hotel',id:ctx.activeSession!.id!,expectedRevision:ctx.activeSession!.revision!,expectedLifecycleStatus:ctx.activeSession!.lifecycleStatus??'active'},
          target:{workflow:'restaurant',id:null,expectedRevision:null,expectedLifecycleStatus:'absent'},criteria:{location:'Colombo'}}}
      : {role:'new_intent',intent:'hotel_search',entities:{},confidence:.99,suggestedAction:'execute_tool',proposedAction:{name:'search',arguments:{}},responseText:'Searching hotels.'}}})}));
    let release!: (value:any)=>void;
    const pending=new Promise<any>(resolve=>{release=resolve;});
    const provider=vi.spyOn(getHotelSearchFlowService(),'handleBrowseSearch').mockReturnValue(pending);
    const outbound=getTwilioOutboundService();
    vi.spyOn(outbound,'isConfigured').mockReturnValue(true);
    const cards=vi.spyOn(outbound,'sendWhatsAppMessages').mockResolvedValue(false);
    const replies=vi.spyOn(outbound,'sendWhatsAppReply').mockResolvedValue(false);
    const send=(id:string,body:string)=>processNormalizedInboundMessage(normalizeInboundMessage({MessageSid:id,From:user,To:'whatsapp:+15550000000',Body:body}),id);
    await send('closure-search','Show me hotel options.');
    await vi.waitFor(()=>expect(provider).toHaveBeenCalledOnce());
    const started=(await hotel.getAuthoritative(user))!;
    await send('closure-switch','Let us look at restaurants in Colombo instead.');
    expect((await loader.load(user))?.flow).toBe('restaurant');
    // Observe the actual production persistence boundary called by outbound
    // preparation; its conflict stops delivery before the network adapter.
    const save=vi.spyOn(hotel,'saveResults');
    release({status:'browse_results',criteria:started.criteria,reply:'Late hotels',browseResponse:{results:[{name:'Delayed test hotel'}]}});
    await vi.waitFor(()=>expect(save).toHaveBeenCalledOnce());
    // Vitest records a settled rejected async spy as a throw result.
    await vi.waitFor(()=>expect(save.mock.results[0]).toMatchObject({type:'throw',value:{name:'PersistenceError',status:'conflict'}}));
    expect(cards).not.toHaveBeenCalled(); expect(replies).not.toHaveBeenCalled();
    expect((await loader.load(user))?.flow).toBe('restaurant');
    expect((await hotel.getAuthoritative(user))?.lifecycleStatus).toBe('paused');
  });
  it.each(['restaurant','excursion'] as const)('persists hotel to %s and reloads the authoritative active workflow',async flow => {
    await expect(control.transitionToDraftForEventlessCompatibility(user,await switchPlan(flow),'explicit service switch',{event:undefined}))
      .rejects.toMatchObject({code:'INVALID_WORKFLOW_OUTPUT'});
    expect((await hotel.getAuthoritative(user))?.lifecycleStatus).toBe('active');
    expect(await restaurant.getAuthoritative(user)).toBeNull();
    expect(await excursion.getAuthoritative(user)).toBeNull();
  });
  it('does not reach a lifecycle writer through event-less compatibility',async () => {
    vi.spyOn(restaurant,'saveAwaitingPreferences').mockRejectedValueOnce(new Error('injected target write failure'));
    await expect(control.transitionToDraftForEventlessCompatibility(user,await switchPlan('restaurant'),'switch',{event:undefined}))
      .rejects.toMatchObject({code:'INVALID_WORKFLOW_OUTPUT'});
    expect((restaurant.saveAwaitingPreferences as any).mock.calls).toHaveLength(0);
    expect((await hotel.getAuthoritative(user))?.lifecycleStatus).toBe('active');
    expect(await restaurant.getAuthoritative(user)).toBeNull();
  });
  it('does not attempt compensation for an unauthorized event-less transition',async () => {
    vi.spyOn(restaurant,'saveAwaitingPreferences').mockRejectedValueOnce(new Error('injected target write failure'));
    vi.spyOn(hotel,'resume').mockRejectedValueOnce(new Error('injected resume failure'));
    await expect(control.transitionToDraftForEventlessCompatibility(user,await switchPlan('restaurant'),'switch',{event:undefined}))
      .rejects.toMatchObject({code:'INVALID_WORKFLOW_OUTPUT'});
    expect((hotel.resume as any).mock.calls).toHaveLength(0);
    expect((await loader.load(user))?.flow).toBe('hotel');
    expect((await hotel.getAuthoritative(user))?.lifecycleStatus).toBe('active');
    expect(await restaurant.getAuthoritative(user)).toBeNull();
  });
  it('accepts one canonical event and rejects its duplicate before a second operation',async () => {
    const event=createInboundConversationEvent(normalizeInboundMessage({MessageSid:'closure-duplicate',From:user,To:'whatsapp:+15550000000',Body:'Show options'}),'closure-duplicate');
    const operation=vi.fn();
    await control.acceptEvent(event); operation();
    await expect(control.acceptEvent(event)).rejects.toMatchObject({code:'DUPLICATE_EVENT'});
    expect(operation).toHaveBeenCalledOnce();
    expect((await pool.query('SELECT count(*)::int AS n FROM journey_inbound_events WHERE user_key=$1',[user])).rows[0].n).toBe(1);
  });
  it('persists restaurant preferences without running a provider and rejects a stale revision',async () => {
    await expect(control.transitionToDraftForEventlessCompatibility(user,await switchPlan('restaurant'),'switch',{event:undefined}))
      .rejects.toMatchObject({code:'INVALID_WORKFLOW_OUTPUT'});
    expect(await restaurant.getAuthoritative(user)).toBeNull();
    expect((await hotel.getAuthoritative(user))?.lifecycleStatus).toBe('active');
  });
  it('resumes the explicitly selected paused workflow using durable state',async () => {
    await expect(control.transitionToDraftForEventlessCompatibility(user,await switchPlan('excursion'),'switch',{event:undefined}))
      .rejects.toMatchObject({code:'INVALID_WORKFLOW_OUTPUT'});
    expect((await loader.load(user))?.flow).toBe('hotel');
    expect((await hotel.getAuthoritative(user))?.lifecycleStatus).toBe('active');
    expect(await excursion.getAuthoritative(user)).toBeNull();
  });

  it('runs private production adapters through the owning factory registry and injected vertical services', async () => {
    initProfileService({ getProfile: async (userId: string) => ({
      userId, form: { preferredName: 'Factory fixture' }, createdAt: new Date(), updatedAt: new Date(),
    }) } as any);
    initProfileGate({ check: async () => ({ complete: true }) } as any);

    const hotelSearch = vi.fn(async (criteria: Record<string, unknown>) => ({
      status: 'provider_not_connected', criteria, reply: 'factory A hotel result',
    }));
    const excursionSearch = vi.fn(async (criteria: Record<string, unknown>) => ({
      status: 'provider_not_connected', criteria, reply: 'factory A excursion result',
    }));
    const restaurantSearch = vi.fn(async (criteria: Record<string, unknown>) => ({
      status: 'provider_not_connected', criteria, reply: 'factory B restaurant result',
    }));
    const sentA: string[] = [];
    const sentB: string[] = [];
    const outbound = (sent: string[]) => ({
      isConfigured: () => false,
      sendWhatsAppReply: vi.fn(async (_to: string, body: string) => { sent.push(body); return true; }),
      sendWhatsAppMessages: vi.fn(async () => false),
    });
    const semantic = (text: string) => {
      const flow = /excursion/i.test(text) ? 'excursion' : /restaurant/i.test(text) ? 'restaurant' : 'hotel';
      const entities = flow === 'excursion' ? { destination: 'Kandy' } : { location: 'Galle' };
      return {
        role: 'new_intent', intent: `${flow}_search`, entities, confidence: 0.99,
        suggestedAction: 'execute_tool', proposedAction: { name: 'search', arguments: {} },
        responseText: `Searching ${flow}.`,
      };
    };
    const makePlane = () => new ConversationControlPlane({
      interpretingOrchestrator: new Orchestrator({
        llmInterpreter: { interpret: async (_prompt: unknown, context: any) => semantic(context.message.text) },
      }),
    });
    const planeA = makePlane();
    const planeB = makePlane();
    const factoryA = createConversationMessageService({
      controlPlane: planeA,
      canonicalProcessor: new CanonicalMessageProcessor(planeA),
      workflowExecutors: createProductionWorkflowExecutorRegistry(),
      hotelSearchFlow: {
        handleBrowseSearch: hotelSearch, handleBookingCheck: vi.fn(), buildBrowseResultsPageReply: vi.fn(),
      } as any,
      excursionSearchFlow: { handleBrowseSearch: excursionSearch, buildBrowseResultsPageReply: vi.fn() } as any,
      outboundService: outbound(sentA) as any,
    });
    const factoryB = createConversationMessageService({
      controlPlane: planeB,
      canonicalProcessor: new CanonicalMessageProcessor(planeB),
      workflowExecutors: createProductionWorkflowExecutorRegistry(),
      restaurantSearchFlow: { handleBrowseSearch: restaurantSearch, buildBrowseResultsPageReply: vi.fn() } as any,
      outboundService: outbound(sentB) as any,
    });
    const inbound = (factoryUser: string, messageId: string, body: string) => normalizeInboundMessage({
      MessageSid: messageId, From: factoryUser, To: 'whatsapp:+15550000000', Body: body,
    });

    const [hotelReply, restaurantReply] = await Promise.all([
      factoryA.processNormalizedInboundMessage(inbound(factoryUsers[0], 'factory-a-hotel', 'Show hotel options in Galle.'), 'factory-a-hotel'),
      factoryB.processNormalizedInboundMessage(inbound(factoryUsers[1], 'factory-b-restaurant', 'Show restaurant options in Galle.'), 'factory-b-restaurant'),
    ]);
    const excursionReply = await factoryA.processNormalizedInboundMessage(
      inbound(factoryUsers[2], 'factory-a-excursion', 'Show excursion options in Kandy.'), 'factory-a-excursion'
    );

    expect(hotelReply.reply).toBe('factory A hotel result');
    expect(restaurantReply.reply).toBe('factory B restaurant result');
    expect(excursionReply.reply).toBe('factory A excursion result');
    expect(hotelSearch).toHaveBeenCalledOnce();
    expect(excursionSearch).toHaveBeenCalledOnce();
    expect(restaurantSearch).toHaveBeenCalledOnce();
    expect(sentA).toEqual([]);
    expect(sentB).toEqual([]);
    expect((await loader.load(factoryUsers[0]))?.flow).toBe('hotel');
    expect((await loader.load(factoryUsers[1]))?.flow).toBe('restaurant');
    expect((await loader.load(factoryUsers[2]))?.flow).toBe('excursion');
  });
});
