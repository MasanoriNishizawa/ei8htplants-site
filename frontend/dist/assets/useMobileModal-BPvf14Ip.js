import{r as c,ah as m,j as u}from"./index-BIdudGbs.js";const f=640,p=`
@media (max-width: ${f}px) {
  /* 背景: 全面に広げ、上寄せにして背景自体を縦スクロールさせる。下の大きな余白はキーボード分 */
  .admin-modal-overlay {
    align-items: flex-start !important;
    padding: 12px 12px 50vh !important;
    padding-bottom: 45dvh !important;
    overflow-y: auto !important;
    -webkit-overflow-scrolling: touch;
    overscroll-behavior: contain;
    height: 100vh;
    height: 100dvh;
    box-sizing: border-box;
  }
  /* 枠: 高さ上限と内側スクロールをやめる（二重スクロールと中央寄せのずれを防ぐ） */
  .admin-modal-box {
    max-height: none !important;
    overflow-y: visible !important;
    box-sizing: border-box;
  }
  /* ボタン行: 枠の下端に貼り付ける */
  .admin-modal-actions {
    position: sticky;
    bottom: 0;
    background: #fff;
    padding-top: 12px;
    padding-bottom: 4px;
    border-top: 1px solid #eee;
    z-index: 1;
  }
}
`;function x(){return u.jsx("style",{children:p})}function h(n){const s=c.useRef(null);return m(n),c.useEffect(()=>{if(!n)return;const t=s.current,o=window.visualViewport,i=()=>{const e=document.activeElement;if(!(e instanceof HTMLElement)||!(t!=null&&t.contains(e))||!/^(INPUT|TEXTAREA|SELECT)$/.test(e.tagName))return;const l=o?o.offsetTop+o.height:window.innerHeight,d=e.getBoundingClientRect();(d.top<0||d.bottom>l-8)&&e.scrollIntoView({block:"center"})};let r;const a=()=>{window.clearTimeout(r),r=window.setTimeout(i,350)};return o==null||o.addEventListener("resize",i),t==null||t.addEventListener("focusin",a),()=>{window.clearTimeout(r),o==null||o.removeEventListener("resize",i),t==null||t.removeEventListener("focusin",a)}},[n]),s}export{x as M,h as u};
