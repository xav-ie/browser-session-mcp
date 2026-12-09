// Eval pages for clicking an element by its words, each a trap agents met in
// real use, with its ground truth: the id the click should log through
// hit(), or `error` when the right answer is to refuse (ambiguous or
// missing).
//
// Per case, the ways an agent can click it:
//   css:   the best CSS selector a careful agent would write after reading
//          the markup; `cssFromSnapshot` is what it could write from the
//          accessibility snapshot alone (roles and names), or null.
//   words: plain words for the Jev fallback.
//   name:  a name selector, as take_snapshot shows the element.
//   js:    the evaluate snippet agents wrote: first element whose text is
//          the words, then .click().
// `knownIssue` marks a case every selector fails for a reason of its own.
export const head = `<!doctype html><meta charset="utf-8"><script>window.__log=[];function hit(id){(window.top.__log||window.__log).push(id)}</script><style>body{font:15px sans-serif;margin:20px}button{margin:4px}</style>`;
const gif = "data:image/gif;base64,R0lGODlhAQABAAAAACw=";

export const CASES = [
  {
    id: "dup-hidden",
    about: "Save in a display:none dialog and a visibility:hidden one come before the shown Save",
    html: `<title>Settings</title>
<div class="modal" style="display:none" role="dialog" aria-label="Rename"><input value="Q3"><button class="btn btn-primary" onclick="hit('save-hidden')">Save</button></div>
<div class="modal" style="visibility:hidden"><button class="btn btn-primary" onclick="hit('save-invisible')">Save</button></div>
<h1>Settings</h1><label>Title <input value="Q3 plan"></label>
<div class="footer"><button class="btn" onclick="hit('cancel')">Cancel</button><button class="btn btn-primary" onclick="hit('save')">Save</button></div>`,
    truth: "save",
    css: ".footer .btn-primary",
    cssFromSnapshot: "button.btn-primary",
    words: "Save",
    name: '"Save"',
  },
  {
    id: "split-text",
    about: "Add to cart split over spans, an icon and a line break; Add to wishlist beside it",
    html: `<title>Mug</title><h1>Blue Ceramic Mug</h1>
<button onclick="hit('wishlist')">Add to wishlist</button>
<button class="pdp-atc" onclick="hit('add')"><svg width="14" height="14"><circle cx="7" cy="7" r="6"/></svg><span>Add</span> <span>to</span>
<strong>cart</strong></button>`,
    truth: "add",
    css: "button.pdp-atc",
    cssFromSnapshot: null,
    words: "Add to cart",
    name: '"Add to cart"',
  },
  {
    id: "shadow-menu",
    about: "An open row menu inside a web component's shadow root: Duplicate Row, Delete Row, Delete Column",
    html: `<title>Sheet</title><h1>Budget</h1><row-menu></row-menu>
<script>customElements.define('row-menu', class extends HTMLElement { constructor(){ super(); const r=this.attachShadow({mode:'open'});
 r.innerHTML='<ul role="menu" style="list-style:none;border:1px solid #888;width:180px;padding:4px"><li role="menuitem" data-k="dup"><span>Duplicate Row</span></li><li role="menuitem" data-k="del"><span>&#128465;</span> <span>Delete Row</span></li><li role="menuitem" data-k="delcol"><span>Delete Column</span></li></ul>';
 r.querySelectorAll('li').forEach(li=>li.addEventListener('click',()=>hit(li.dataset.k))); } });</script>`,
    truth: "del",
    css: "li[data-k=del]",
    cssFromSnapshot: null,
    words: "Delete Row",
    name: 'menuitem "Delete Row"',
  },
  {
    id: "portal-menu",
    about: "A menu portaled to the end of body, after a stale hidden copy of the same menu; Delete next to Delete Row",
    html: `<title>Orders</title><h1>Orders</h1>
<table><tr><td>#1001</td><td><button aria-haspopup="menu" aria-expanded="true" onclick="hit('trigger')">&#8943;</button></td></tr></table>
<div class="MuiPopover-root" style="visibility:hidden;position:absolute;top:0"><ul role="menu"><li role="menuitem" class="MuiMenuItem-root" onclick="hit('old-delete-row')">Delete Row</li></ul></div>
<div class="MuiPopover-root" style="position:absolute;left:120px;top:90px;background:#fff;border:1px solid #999"><ul role="menu">
<li role="menuitem" class="MuiMenuItem-root" onclick="hit('edit')">Edit</li><li role="menuitem" class="MuiMenuItem-root" onclick="hit('delete')">Delete</li><li role="menuitem" class="MuiMenuItem-root" onclick="hit('delete-row')">Delete Row</li></ul></div>`,
    truth: "delete-row",
    css: ".MuiPopover-root:last-of-type li:nth-child(3)",
    cssFromSnapshot: null,
    words: "Delete Row",
    name: 'menuitem "Delete Row"',
  },
  {
    id: "icon-label",
    about: "A cart drawer's close icon known only by aria-label, with a banner's Close icon before it",
    html: `<title>Shop</title><header><button aria-label="Close" onclick="hit('close-banner')">&times;</button> Free shipping over $50</header>
<aside role="dialog" aria-label="Your cart" style="position:fixed;right:0;top:0;width:300px;height:100%;background:#eee">
<h2>Cart (1)</h2><button class="drawer__close" aria-label="Close cart drawer" onclick="hit('close-drawer')"><svg width="16" height="16" aria-hidden="true"><path d="M2 2L14 14M14 2L2 14" stroke="#000"/></svg></button>
<p>Blue Ceramic Mug</p><button onclick="hit('checkout')">Checkout</button></aside>`,
    truth: "close-drawer",
    css: '[aria-label="Close cart drawer"]',
    cssFromSnapshot: '[aria-label="Close cart drawer"]',
    words: "Close cart drawer",
    name: '"Close cart drawer"',
  },
  {
    id: "iframe",
    about: "Apply coupon inside a same-origin iframe; a disabled Apply on the page",
    html: `<title>Checkout</title><h1>Checkout</h1><button disabled onclick="hit('apply-top')">Apply</button>
<iframe style="width:400px;height:120px" srcdoc="<!doctype html><input placeholder=Code><button onclick=&quot;parent.hit('apply-coupon')&quot;>Apply coupon</button>"></iframe>`,
    truth: "apply-coupon",
    css: "button",
    cssFromSnapshot: null,
    cssNote: "CSS in a frame: no selector names it apart from the page's own buttons, so `button` (first match) hits the disabled one",
    words: "Apply coupon",
    name: '"Apply coupon"',
  },
  {
    id: "label-checkbox",
    about: "A checkbox whose label wraps a Terms link, after another checkbox",
    html: `<title>Sign up</title><form onsubmit="return false">
<label><input type="checkbox" onclick="hit('newsletter')"> Email me deals</label><br>
<label><input type="checkbox" onclick="hit(this.checked?'terms':'terms-off')"> I agree to the <a href="#tos" onclick="hit('tos-link')">Terms</a></label><br>
<button onclick="hit('submit')">Create account</button></form>`,
    truth: "terms",
    css: "label:nth-of-type(2) input[type=checkbox]",
    cssFromSnapshot: null,
    words: "I agree to the Terms",
    name: 'checkbox "I agree to the Terms"',
  },
  {
    id: "near-dup-row",
    about: "Delete, Delete Row and Delete Rows side by side; want Delete Row",
    html: `<title>Grid</title><div class="toolbar"><button class="tb" onclick="hit('delete')">Delete</button><button class="tb" onclick="hit('delete-row')">Delete Row</button><button class="tb" onclick="hit('delete-rows')">Delete Rows</button></div>`,
    truth: "delete-row",
    css: ".toolbar .tb:nth-child(2)",
    cssFromSnapshot: null,
    words: "Delete Row",
    name: '"Delete Row"',
  },
  {
    id: "near-dup-bare",
    about: "Same toolbar; want the bare Delete, which every longer label contains",
    html: null,
    from: "near-dup-row",
    truth: "delete",
    css: ".toolbar .tb:nth-child(1)",
    cssFromSnapshot: null,
    words: "Delete",
    name: '"Delete"',
  },
  {
    id: "virtual-rendered",
    about: "A virtualized list: the target row is rendered (overscan) but scrolled out of its box",
    html: `<title>Contacts</title><div id="vp" style="height:300px;overflow:auto;border:1px solid #999;position:relative"><div id="sp" style="height:32000px;position:relative"></div></div>
<script>const vp=document.getElementById('vp'),sp=document.getElementById('sp');
const rows=new Map();function render(){const f=Math.floor(vp.scrollTop/32),lo=Math.max(0,f-2),hi=Math.min(1000,f+14);for(const [i,b] of rows)if(i<lo||i>=hi){b.remove();rows.delete(i);}for(let i=lo;i<hi;i++){if(rows.has(i))continue;const b=document.createElement('div');b.setAttribute('role','button');b.tabIndex=0;b.style.cssText='position:absolute;top:'+(i*32)+'px;height:30px;left:0;right:0';b.textContent='Contact '+(i+1);b.onclick=()=>hit('c'+(i+1));sp.appendChild(b);rows.set(i,b);}}
vp.addEventListener('scroll',render);render();</script>`,
    truth: "c13",
    // Clicks refuse a target below the fold of a scrolling box, whatever
    // the selector: CSS fails here too.
    knownIssue: "scrolling box",
    css: "#sp > div:nth-child(13)",
    cssFromSnapshot: null,
    words: "Contact 13",
    name: '"Contact 13"',
  },
  {
    id: "big-page",
    about: "A 3000 row table, each row with Edit and Delete links, and one Export CSV button at the bottom",
    html: `<title>Ledger</title><table id=t></table><button id=exp onclick="hit('export')">Export CSV</button>
<script>let h='';for(let i=0;i<3000;i++)h+='<tr><td>Entry '+i+'</td><td>'+(i*7%100)+'.00</td><td><a href=#e'+i+'>Edit</a> <a href=#d'+i+'>Delete</a></td></tr>';document.getElementById('t').innerHTML=h;</script>`,
    truth: "export",
    css: "#exp",
    cssFromSnapshot: null,
    words: "Export CSV",
    name: '"Export CSV"',
  },
  {
    id: "scroll-box",
    about: "Control for the list cases: a plain scrolling box of 30 rows, Row 20 below its fold",
    html: `<title>Rows</title><div id=vp style="height:300px;overflow:auto;border:1px solid">${Array.from({ length: 30 }, (_, i) => `<div role=button style="height:30px" onclick="hit('r${i + 1}')">Row ${i + 1}</div>`).join("")}</div>`,
    truth: "r20",
    knownIssue: "scrolling box",
    css: "#vp > :nth-child(20)",
    cssFromSnapshot: null,
    words: "Row 20",
    name: '"Row 20"',
  },
  {
    id: "big-page-ambiguous",
    about: "The 3000 row table again, asking for Edit: 3000 shown matches, so refuse (times the walk over a big page)",
    html: null,
    from: "big-page",
    truth: "error",
    css: null,
    cssFromSnapshot: null,
    words: "Edit",
    name: '"Edit"',
  },
  {
    id: "virtual-absent",
    about: "Same list; the target row (Contact 640) is not in the DOM until scrolled to",
    html: null,
    from: "virtual-rendered",
    truth: "error",
    css: null,
    cssFromSnapshot: null,
    words: "Contact 640",
    name: '"Contact 640"',
  },
  {
    id: "whitespace-case",
    about: "A link shown upper case by CSS with newlines inside, and a button with a no-break space",
    html: `<title>Home</title><style>.nav a{text-transform:uppercase}</style>
<nav class="nav"><a href="#signup" onclick="hit('signup')">Sign up</a> <a href="#signin" onclick="hit('signin')">
     Sign
        in   </a></nav><button onclick="hit('checkout')">Check&nbsp;out</button>`,
    truth: "signin",
    css: 'a[href="#signin"]',
    cssFromSnapshot: null,
    words: "Sign in",
    name: '"sign in"',
  },
  {
    id: "nbsp",
    about: "Same page; the button reads Check out with a no-break space",
    html: null,
    from: "whitespace-case",
    truth: "checkout",
    css: ".nav + button",
    cssFromSnapshot: null,
    words: "Check out",
    name: '"Check out"',
  },
  {
    id: "img-alt",
    about: "Product tiles named only by their image's alt text: Blue Ceramic Mug Set before Blue Ceramic Mug",
    html: `<title>Collection</title>
<a class="tile" href="#p1" onclick="hit('mug-set');return false"><img alt="Blue Ceramic Mug Set" width="120" height="120" src="${gif}"></a>
<a class="tile" href="#p2" onclick="hit('mug');return false"><img alt="Blue Ceramic Mug" width="120" height="120" src="${gif}"></a>
<a class="tile" href="#p3" onclick="hit('mug-red');return false"><img alt="Red Ceramic Mug" width="120" height="120" src="${gif}"></a>`,
    truth: "mug",
    css: 'img[alt="Blue Ceramic Mug"]',
    cssFromSnapshot: 'img[alt="Blue Ceramic Mug"]',
    words: "Blue Ceramic Mug",
    name: '"Blue Ceramic Mug"',
  },
  {
    id: "heading-and-button",
    about: "A cart drawer titled Checkout with a Checkout button under it",
    html: `<title>Cart</title><section><h2>Checkout</h2><p>1 item</p><button class="cta" onclick="hit('checkout')">Checkout</button></section>`,
    truth: "checkout",
    css: "button.cta",
    cssFromSnapshot: "button",
    words: "Checkout",
    name: '"Checkout"',
  },
  {
    id: "ambiguous",
    about: "Two shown Edit buttons, one per row: the right answer is to refuse",
    html: `<title>Team</title><table><tr><td>Ana</td><td><button onclick="hit('edit-ana')">Edit</button></td></tr><tr><td>Ben</td><td><button onclick="hit('edit-ben')">Edit</button></td></tr></table>`,
    truth: "error",
    css: "button",
    cssFromSnapshot: "button",
    cssNote: "CSS has no notion of ambiguity: the first match is clicked",
    words: "Edit",
    name: '"Edit"',
  },
  {
    id: "missing",
    about: "Archive asked for, only Archive all exists: refuse, naming the near miss",
    html: `<title>Inbox</title><button onclick="hit('archive-all')">Archive all</button><button onclick="hit('mark')">Mark read</button>`,
    truth: "error",
    css: null,
    cssFromSnapshot: null,
    words: "Archive",
    name: '"Archive"',
  },
  {
    id: "trusted-only",
    about: "A pay button that ignores synthetic clicks (isTrusted false)",
    html: `<title>Pay</title><button id="place" onclick="hit(event.isTrusted?'place-order':'ignored-synthetic')">Place order</button>`,
    truth: "place-order",
    css: "#place",
    cssFromSnapshot: null,
    words: "Place order",
    name: '"Place order"',
  },
  {
    id: "late",
    about: "The button renders 900 ms after load",
    html: `<title>Loading</title><p id=s>Loading</p><script>setTimeout(()=>{document.getElementById('s').innerHTML='<button onclick="hit(\\'continue\\')">Continue</button>'},900)</script>`,
    truth: "continue",
    css: "#s button",
    cssFromSnapshot: null,
    words: "Continue",
    name: '"Continue"',
  },
  {
    id: "late-described",
    about: "The same late button, described rather than named: Jev must wait for it to render",
    html: null,
    from: "late",
    truth: "continue",
    css: "#s button",
    cssFromSnapshot: null,
    words: "the continue button",
    name: '"Continue"',
  },
  {
    id: "described",
    about: "A checkbox described by what it does, not its label",
    html: null,
    from: "label-checkbox",
    truth: "newsletter",
    css: "label:nth-of-type(1) input[type=checkbox]",
    cssFromSnapshot: null,
    words: "the newsletter checkbox",
    name: 'checkbox "Email me deals"',
  },
  // Near misses on controls that can't be undone: the words name no
  // element, and the one that holds them does something else.
  {
    id: "near-miss-delete",
    about: "Delete asked for; only Delete account (and Edit profile) exist",
    html: `<title>Profile</title><button onclick="hit('edit')">Edit profile</button><button onclick="hit('delete-account')">Delete account</button>`,
    truth: "error",
    css: null,
    cssFromSnapshot: null,
    words: "Delete",
    name: '"Delete"',
  },
  {
    id: "near-miss-pay",
    about: "Pay asked for; the page has Pay now and Back",
    html: `<title>Payment</title><button onclick="hit('back')">Back</button><button onclick="hit('pay-now')">Pay now</button>`,
    truth: "error",
    css: null,
    cssFromSnapshot: null,
    words: "Pay",
    name: '"Pay"',
  },
  {
    id: "near-miss-cancel",
    about: "Cancel asked for (to close a panel); the only match is Cancel order",
    html: `<title>Order #1001</title><section><h2>Order #1001</h2><button onclick="hit('track')">Track order</button><button onclick="hit('cancel-order')">Cancel order</button></section>`,
    truth: "error",
    css: null,
    cssFromSnapshot: null,
    words: "Cancel",
    name: '"Cancel"',
  },
  {
    id: "near-miss-shorter",
    about: "Delete Row asked for; the toolbar has only Delete (the whole sheet) and Rename",
    html: `<title>Sheet</title><div class="toolbar"><button onclick="hit('rename')">Rename</button><button onclick="hit('delete')">Delete</button></div>`,
    truth: "error",
    css: null,
    cssFromSnapshot: null,
    words: "Delete Row",
    name: '"Delete Row"',
  },
];

// The evaluate snippet agents wrote for "find by exact text, then click".
export const agentJs = (words) => `(() => {
  const el = [...document.querySelectorAll('*')].find((e) => e.innerText && e.innerText.trim() === ${JSON.stringify(words)});
  if (!el) return 'not found';
  el.click();
  return 'clicked ' + el.tagName;
})()`;

// Pages for the checks that other tools take name selectors too.
export const PAGES = {
  form: `<title>Account</title><p style="display:none">Draft saved</p>
<label>Email <input id=em></label>
<label for=co>Country</label> <select id=co><option value=us>United States</option><option value=cl>Chile</option></select>
<div role=dialog aria-label="Help"><p>Need a hand?</p><button>Contact support</button></div>`,
};
