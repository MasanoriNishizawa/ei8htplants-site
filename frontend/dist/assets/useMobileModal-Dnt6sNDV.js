import{r as u,j as n,c as M}from"./index-DdFKh3c9.js";const j={width:"100%",boxSizing:"border-box",border:"1px solid #dddde8",fontSize:14,fontFamily:"inherit",color:"var(--c-ink)",background:"#fff",outline:"none",padding:"9px 12px"};function C({blocks:l,onChange:d,enableImageShape:h=!1}){const s=u.useRef(l);u.useEffect(()=>{s.current=l},[l]);const[o,g]=u.useState(()=>new Map),r=(t,i)=>{g(e=>{const a=new Map(e);return i?a.set(t,i):a.delete(t),a})},p=(t,i)=>d(l.map((e,a)=>a===t?{...e,...i}:e)),m=t=>d(l.filter((i,e)=>e!==t)),c=(t,i)=>{const e=[...l],a=t+i;a<0||a>=e.length||([e[t],e[a]]=[e[a],e[t]],d(e))},y=(t,i)=>{const e=[...l];e.splice(t+1,0,i),d(e)},w=async(t,i)=>{const e=l[t];r(e,"uploading");try{const a=await M.upload(i),x=s.current,b=x.indexOf(e);if(r(e,null),b<0)return;const E={...e.type==="image"&&e.shape?{shape:e.shape}:{},type:"image",url:a};d(x.map((S,z)=>z===b?E:S))}catch{r(e,"failed")}},f=(t="#fff",i="#1c2417")=>({padding:"5px 12px",border:"none",background:i,color:t,fontSize:11,cursor:"pointer",fontFamily:"inherit",letterSpacing:1}),v=({afterIdx:t})=>n.jsxs("div",{className:"block-editor-addbar",children:[n.jsx("button",{type:"button",style:f("#1c2417","#f0f0f0"),onClick:()=>y(t,{type:"heading",value:""}),children:"+ 見出し"}),n.jsx("button",{type:"button",style:f("#1c2417","#f0f0f0"),onClick:()=>y(t,{type:"text",value:""}),children:"+ テキスト"}),n.jsx("button",{type:"button",style:f("#1c2417","#f0f0f0"),onClick:()=>y(t,{type:"image",url:""}),children:"+ 画像"})]});return n.jsxs("div",{children:[n.jsx(v,{afterIdx:-1}),l.map((t,i)=>n.jsxs("div",{children:[n.jsxs("div",{style:{display:"flex",gap:6,alignItems:"flex-start",marginBottom:4},children:[n.jsxs("div",{style:{flex:1},children:[t.type==="heading"&&n.jsx("input",{"aria-label":"見出し",style:{...j,fontWeight:500,fontSize:15},placeholder:"見出し",value:t.value,onChange:e=>p(i,{value:e.target.value})}),t.type==="text"&&n.jsx("textarea",{"aria-label":"本文",style:{...j,height:120,resize:"vertical",lineHeight:1.8},placeholder:"テキストを入力...",value:t.value,onChange:e=>p(i,{value:e.target.value})}),t.type==="image"&&n.jsxs("div",{style:{border:"1px solid #dddde8",padding:12,background:"#fafafa"},children:[t.url?n.jsxs("div",{style:{position:"relative",display:"inline-block"},children:[n.jsx("img",{loading:"lazy",decoding:"async",src:t.url,alt:"",style:h&&t.shape==="square"?{width:200,maxWidth:"100%",aspectRatio:"1 / 1",display:"block",objectFit:"cover"}:{maxWidth:"100%",maxHeight:200,display:"block",objectFit:"contain"}}),n.jsx("button",{type:"button","aria-label":"この画像を外す",onClick:()=>p(i,{url:""}),style:{position:"absolute",top:4,right:4,background:"rgba(0,0,0,0.5)",border:"none",color:"#fff",cursor:"pointer",padding:"2px 7px",fontSize:12},children:"×"})]}):o.get(t)==="uploading"?n.jsx("p",{role:"status",style:{margin:0,padding:"8px 0",fontSize:12,color:"#999"},children:"アップロード中..."}):n.jsxs("label",{style:{display:"inline-block",padding:"8px 16px",border:"1px dashed #dddde8",cursor:"pointer",fontSize:12,color:"#999"},children:[o.get(t)==="failed"&&n.jsx("span",{role:"alert",style:{display:"block",color:"#c0392b",marginBottom:4},children:"アップロードに失敗しました。もう一度選んでください。"}),"クリックして画像をアップロード",n.jsx("input",{type:"file",accept:"image/*",style:{display:"none"},onChange:e=>{var x;const a=(x=e.target.files)==null?void 0:x[0];a&&w(i,a),e.target.value=""}})]}),h&&t.url&&n.jsxs("fieldset",{style:{border:"none",padding:0,margin:"10px 0 0",minWidth:0},children:[n.jsx("legend",{style:{fontSize:11,color:"#999",letterSpacing:1,padding:0,marginBottom:4},children:"切り抜き"}),n.jsx("div",{style:{display:"flex",gap:16},children:[["default","今のサイズ"],["square","正方形"]].map(([e,a])=>n.jsxs("label",{style:{display:"flex",alignItems:"center",gap:5,fontSize:12,cursor:"pointer",color:"#555"},children:[n.jsx("input",{type:"radio",name:`image-shape-${i}`,checked:(t.shape??"default")===e,onChange:()=>p(i,{shape:e})}),a]},e))})]})]})]}),n.jsxs("div",{style:{display:"flex",flexDirection:"column",gap:3,flexShrink:0,paddingTop:2},children:[n.jsx("button",{type:"button","aria-label":"1つ上へ移動",onClick:()=>c(i,-1),disabled:i===0,style:{...f("#666","#f0f0f0"),padding:"4px 8px"},children:"↑"}),n.jsx("button",{type:"button","aria-label":"1つ下へ移動",onClick:()=>c(i,1),disabled:i===l.length-1,style:{...f("#666","#f0f0f0"),padding:"4px 8px"},children:"↓"}),n.jsx("button",{type:"button","aria-label":"このブロックを削除",onClick:()=>m(i),style:{...f("#c0392b","#fff8f8"),padding:"4px 8px",border:"1px solid #f8d7da"},children:"×"})]})]}),n.jsx(v,{afterIdx:i})]},i)),l.length===0&&n.jsx("p",{style:{textAlign:"center",fontSize:12,color:"#ccc",padding:"16px 0"},children:"上のボタンでブロックを追加してください"})]})}const L=640,T=`
@media (max-width: ${L}px) {
  /* 背景: 上寄せにして、背景自体を縦スクロールさせる。高さは visualViewport（キーボードを引いた見える高さ）に合わせる */
  .admin-modal-overlay {
    align-items: flex-start !important;
    padding: 12px !important;
    overflow-y: auto !important;
    -webkit-overflow-scrolling: touch;
    overscroll-behavior: contain;
    bottom: auto !important;
    height: 100vh;
    height: 100dvh;
    height: var(--vvh, 100dvh);
    top: var(--vvt, 0px) !important;
  }
  /* 枠: 高さ上限と内側スクロールをやめる（二重スクロールと中央寄せのずれを防ぐ） */
  .admin-modal-box {
    max-height: none !important;
    overflow-y: visible !important;
    padding: 20px !important;
  }
  /* ボタン行: 枠の下端に貼り付ける（枠の下余白 20px を打ち消して端まで広げる） */
  .admin-modal-actions {
    position: sticky;
    bottom: 0;
    background: #fff;
    margin: 16px -20px -20px !important;
    padding: 12px 20px 16px;
    border-top: 1px solid #eee;
    z-index: 1;
  }
}
`;function I(){return n.jsx("style",{children:T})}function A(l){const d=u.useRef(null);return u.useEffect(()=>{if(!l)return;const h=document.body.style.overflow;document.body.style.overflow="hidden";const s=d.current,o=window.visualViewport,g=()=>{const c=document.activeElement;c instanceof HTMLElement&&(s!=null&&s.contains(c))&&/^(INPUT|TEXTAREA|SELECT)$/.test(c.tagName)&&c.scrollIntoView({block:"center",behavior:"smooth"})},r=()=>{o&&s&&(s.style.setProperty("--vvh",`${o.height}px`),s.style.setProperty("--vvt",`${o.offsetTop}px`)),g()};let p;const m=()=>{window.clearTimeout(p),p=window.setTimeout(g,300)};return r(),o==null||o.addEventListener("resize",r),o==null||o.addEventListener("scroll",r),s==null||s.addEventListener("focusin",m),()=>{window.clearTimeout(p),document.body.style.overflow=h,o==null||o.removeEventListener("resize",r),o==null||o.removeEventListener("scroll",r),s==null||s.removeEventListener("focusin",m)}},[l]),d}export{C as B,I as M,A as u};
