// OXI-authored declarations of protocol inputs. No vendor prose/output schemas.
import { z } from 'zod';
import { keepDays, uploadFolder, uploadSize } from './files.ts';

export const pursueArguments = z.strictObject({
  page: z.number().int().nonnegative().describe('Owned page ID from tabs.'),
  goal: z.string().regex(/\S/).describe('The outcome to reach on the page.'),
  values: z.record(z.string(), z.string()).optional().describe('Named text for the task. Keep passwords, tokens, and card details out of this field. Labels with words like password or token are refused.'),
  destinations: z.array(z.strictObject({label:z.string(),url:z.string()})).optional().describe('Labeled URLs the task may navigate to.'),
  maxSteps: z.number().int().min(1).max(40).meta({default:12}).optional().describe('Action limit. Defaults to 12.'),
});
const {$schema: _schema, ...pursueInputSchema} = z.toJSONSchema(pursueArguments, {io:'input'});
type Schema = Record<string, unknown>;
const field = (type: string, description: string, nullable = true): Schema => ({type: nullable ? [type, 'null'] : type, description});
const choice = (values: string[], description: string): Schema => ({type:'string',enum:values,description});
const page = field('integer','Page ID from tabs.',false);
const ref = field('string','Element reference from the latest snapshot.');
const text = (description: string) => field('string',description);
const number = (description: string) => field('number',description);
const flag = (description: string) => field('boolean',description);
const tool = (name:string, description:string, properties:Record<string,Schema>, required:string[] = ['page']) => ({
  name, description, inputSchema:{type:'object',properties,required,additionalProperties:true}
});
export const browserTools = [
  tool('tabs','List, open or close task tabs. Reconnect by listing before acting.',{
    action:choice(['list','active','new','close'],'Tab operation; default list.'), page:field('integer','Tab to close.'),
    url:text('URL for a new tab.'),groupId:text('Own group ID for creation or reconnection.')
  },[]),
  tool('tab_groups','Organize task tabs in a named group.',{
    action:choice(['list','create','update','ungroup','close'],'Group operation; default list.'),
    groupId:text('Group to update, close or reuse.'),pages:{type:['array','null'],items:{type:'integer',minimum:0},description:'Page IDs to group or ungroup.'},
    title:text('Group label.'),collapsed:flag('Collapse the group.'),color:choice(['grey','blue','red','yellow','green','pink','purple','cyan','orange'],'Group color.')
  },[]),
  tool('history','Read history in the assigned profile.',{maxResults:field('integer','Maximum history entries.',false)},[]),
  tool('navigate','Navigate a page; capture fresh references after navigation.',{
    page,action:choice(['url','back','forward','reload'],'Navigation operation; default url.'),url:text('Destination URL for action url.')
  }),
  {
    name:'pursue',
    description:'Use BrowserOS neo Ultrafast for a multi-step task on an owned page. Verify the resulting state with project_browser_read or project_browser_screenshot.',
    inputSchema:pursueInputSchema,
  },
  tool('snapshot','Read the accessibility tree and element references.',{
    page,depth:number('Maximum tree depth.'),mode:choice(['full','interactive'],'Tree detail.')
  }),
  tool('diff','Read changes since the last capture.',{page}),
  tool('act','Interact with page elements. Fill a whole form using fields.',{
    page,kind:choice(['click','click_at','type','type_at','fill','press','hover','hover_at','focus','check','uncheck','select','scroll','drag','drag_at','dialog_accept','dialog_dismiss'],'Input operation.'),ref,
    fields:{type:['array','null'],description:'Form entries for fill.',items:{type:'object',properties:{ref:field('string','Input element reference.',false),value:field('string','Replacement text.',false)},required:['ref','value'],additionalProperties:false}},
    value:text('Fill or select value.'),text:text('Text to type.'),clear:flag('Replace existing text.'),sensitive:flag('Redact sensitive input from the browser audit.'),
    key:text('Keyboard key or combination.'),button:choice(['left','middle','right'],'Mouse button.'),clickCount:field('integer','Click count.'),
    direction:choice(['up','down','left','right'],'Scroll direction.'),amount:number('Scroll distance.'),targetRef:text('Drop target reference.'),
    x:number('Viewport x.'),y:number('Viewport y.'),startX:number('Drag start x.'),startY:number('Drag start y.'),endX:number('Drag end x.'),endY:number('Drag end y.'),
    diff:{anyOf:[choice(['none','summary','full'],'Diff detail.'),{type:'number'},{type:'null'}],description:'Diff mode or character limit.'}
  },['page','kind']),
  tool('download',`Download through an element reference. Returns the path of a copy on the browser host, kept for about ${keepDays} days; upload accepts it in the same thread.`,{page,ref:field('string','Download element reference.',false)},['page','ref']),
  tool('upload',`Select files for a file input. Pass a path that download or pdf returned in this thread, or, if this thread has a machine, copy each file directly into $BB_THREAD_STORAGE/${uploadFolder} there and pass its name. Other paths are refused. Up to ${uploadSize} per call; all files are selected or none.`,{
    page,ref,file:text(`Name of one file in ${uploadFolder}, or a path from download or pdf.`),files:{type:['array','null'],items:{type:'string'},description:'Several files, named in the same way; an empty array clears the selection.'}
  }),
  tool('read','Extract page content in a selected format.',{
    page,format:choice(['markdown','text','links','console'],'Content representation.'),selector:text('Restrict to a CSS subtree.'),
    includeImages:flag('Include image references.'),includeLinks:flag('Include links.'),viewportOnly:flag('Read visible viewport content only.')
  }),
  tool('grep','Search page text or accessibility content.',{
    page,pattern:field('string','Case-insensitive regular expression.',false),over:choice(['ax','content'],'Search source.'),limit:number('Maximum matches.')
  },['page','pattern']),
  tool('screenshot','Capture a page image.',{
    page,format:choice(['jpeg','png','webp'],'Image encoding.'),quality:field('integer','Compression quality.'),annotate:flag('Overlay element references.'),fullPage:flag('Capture the whole page.'),
    scale:choice(['css','device'],'Image pixel scale.'),size:{type:['object','null'],description:'Viewport size cap.',properties:{width:{...field('integer','Maximum width.'),minimum:1,maximum:4096},height:{...field('integer','Maximum height.'),minimum:1,maximum:4096}}}
  }),
  tool('pdf',`Save a page PDF on the browser host. upload accepts the returned path in the same thread; the file is kept for about ${keepDays} days.`,{
    page,background:flag('Compatibility alias for printBackground.'),printBackground:flag('Print page backgrounds.'),landscape:flag('Use landscape orientation.'),preferCSSPageSize:field('boolean','Use the page CSS size.',false)
  }),
  tool('wait','Wait for text or a selector; time is a fixed pause.',{
    page,for:choice(['text','selector','time'],'Wait condition.'),value:{anyOf:[{type:'string'},{type:'number'},{type:'null'}],description:'Text/selector to match, or milliseconds for time.'},timeout:number('Maximum wait in milliseconds.')
  }),
  tool('windows','List, create or close assigned-profile windows.',{
    action:choice(['list','create','close'],'Window operation.'),windowId:field('integer','Window to close.')
  },[]),
  tool('evaluate_in_page','Execute code in the page context only when reads cannot answer. The site can observe it.',{
    page,code:text('JavaScript body; return a value.'),func:text('Function expression; alternative to code.'),maxChars:field('integer','Maximum inline result bytes.'),
    settle:flag('Wait for asynchronous page effects.'),timeout:number('Execution limit in milliseconds.')
  })
];
