import{r as m,al as h,j as p}from"./index-BeaS-2oM.js";import{u}from"./useModalFocusTrap-BsIySvkm.js";const l=640,x=`
/* 下から出る詳細シート（.admin-sheet-box。PC・スマホ共通）: 高さの上限は見える高さの 85%。既定は vh（dvh 非対応ブラウザでは --app-height）。はみ出す分は中でスクロールする */
.admin-sheet-box {
  max-height: calc(var(--app-height, 100vh) * 0.85);
  overflow-y: auto;
  overscroll-behavior: contain;
  -webkit-overflow-scrolling: touch;
}
@supports (height: 100dvh) {
  /* dvh 対応ブラウザ: アドレスバーを除いた高さを基準にする */
  .admin-sheet-box { max-height: 85dvh; }
}
@media (max-width: ${l}px) {
  /* 背景: 全面に広げ、上寄せにして背景自体を縦スクロールさせる。下の余白は 12px */
  .admin-modal-overlay {
    align-items: flex-start !important;
    --modal-pad-bottom: 12px;
    padding: 12px 12px var(--modal-pad-bottom) !important;
    overflow-y: auto !important;
    -webkit-overflow-scrolling: touch;
    overscroll-behavior: contain;
    height: var(--app-height, 100vh);
    box-sizing: border-box;
  }
  /* 枠: 高さ上限と内側スクロールをやめる（二重スクロールと中央寄せのずれを防ぐ） */
  .admin-modal-box {
    max-height: none !important;
    overflow-y: visible !important;
    box-sizing: border-box;
  }
  /* ボタン行: スクロール領域（オーバーレイ）の下端（bottom: 0）に貼り付ける。
     以前は下の余白の分だけ負の bottom で下げていたが、端末によって画面の中ほどに出てしまったため、余白を 12px にして bottom: 0 にした */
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
@supports (height: 100dvh) {
  @media (max-width: ${l}px) {
    /* dvh 対応ブラウザ: オーバーレイの高さを dvh にする */
    .admin-modal-overlay { height: 100dvh; }
  }
}
`;function g(){return p.jsx("style",{children:x})}function w(i,b){const n=m.useRef(null);return h(i),u(i,n),m.useEffect(()=>{if(!i)return;const o=n.current,t=window.visualViewport,r=()=>{const e=document.activeElement;if(!(e instanceof HTMLElement)||!(o!=null&&o.contains(e))||!/^(INPUT|TEXTAREA|SELECT)$/.test(e.tagName))return;const c=t?t.offsetTop+t.height:window.innerHeight,d=e.getBoundingClientRect();(d.top<0||d.bottom>c-8)&&e.scrollIntoView({block:"center"})};let a;const s=()=>{window.clearTimeout(a),a=window.setTimeout(r,350)};return t==null||t.addEventListener("resize",r),o==null||o.addEventListener("focusin",s),()=>{window.clearTimeout(a),t==null||t.removeEventListener("resize",r),o==null||o.removeEventListener("focusin",s)}},[i]),n}export{g as M,w as u};
