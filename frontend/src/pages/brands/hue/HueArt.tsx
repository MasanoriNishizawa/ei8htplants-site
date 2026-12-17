/*
 * HUE のページで使う絵（SVG）。写真ではなく線と面で描いた、陶器の鉢と植物の絵。
 * 使うのはトップの最初の画面の主役の絵（HuePotIllustration）だけ。装飾のアイコン（小さな線画・ピクトグラム）は使わない方針のため、
 * 以前あった「一鉢ができるまで」の線画（HueCraftIcon）と、写真の無い枠の鉢の線画（HuePotMark）は削除した。
 * 飾りなので aria-hidden にし、読み上げの対象にしない。色・動きは hueMotion.css の hue-potart-* に付ける
 * （index.css の古い hue-art-* は使わない）。
 */

/**
 * トップの最初の画面に置く「一鉢」の絵。窓辺の棚に置いた、陶器の鉢と植物を描く。
 * 動くとき（hueMotion.css）: 1. 鉢の輪郭が静かに描かれる 2. 釉薬の面と光沢がふわっと現れる
 * 3. 植物が下から立ち上がる 4. その後はごく小さく揺れ続ける（10 秒以上の周期）。
 * 動きを止めるとき（hue-calm-still・prefers-reduced-motion）は、最初から描き終えた姿で表示する。
 * @returns 一鉢の SVG 要素
 */
export function HuePotIllustration() {
  return (
    <svg className="hue-potart" viewBox="0 0 400 440" aria-hidden="true" focusable="false">
      <defs>
        {/* 鉢の釉薬: 左上から光が当たった、やわらかい生成りから土の色へのグラデーション */}
        <radialGradient id="hue-potart-glaze" cx="36%" cy="30%" r="80%">
          <stop offset="0" stopColor="#f6efe4" />
          <stop offset=".45" stopColor="#e2d3bf" />
          <stop offset="1" stopColor="#b89a7e" />
        </radialGradient>
        {/* 鉢の口の内側: 少し暗い土の色 */}
        <linearGradient id="hue-potart-soil" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#7c6551" />
          <stop offset="1" stopColor="#5f4c3d" />
        </linearGradient>
        {/* 棚に落ちるやわらかい影: 中心が濃く、外へ向かって消える */}
        <radialGradient id="hue-potart-shadow" cx="50%" cy="50%" r="50%">
          <stop offset="0" stopColor="rgba(92, 72, 54, .28)" />
          <stop offset="1" stopColor="rgba(92, 72, 54, 0)" />
        </radialGradient>
      </defs>

      {/* 棚の板と、鉢の下に落ちる影 */}
      <rect className="hue-potart-shelf" x="28" y="392" width="344" height="7" rx="3.5" />
      <ellipse className="hue-potart-shadow" cx="204" cy="392" rx="124" ry="13" fill="url(#hue-potart-shadow)" />

      {/* 植物: 鉢の口から立ち上がる茎と、丸みのある葉（形・色は主張しすぎない、穏やかな緑） */}
      <g className="hue-potart-plant">
        {/* 立ち上がる動き（外側の g）と、ごく小さな揺れ（内側の g）を分ける。同じ要素に 2 つの transform の動きを重ねられないため */}
        <g className="hue-potart-sway">
        <path className="hue-potart-stem" d="M200 252 C 198 214 186 180 168 150" />
        <path className="hue-potart-stem" d="M202 252 C 206 206 220 170 240 138" />
        <path className="hue-potart-stem" d="M201 252 C 201 220 200 190 202 120" />
        <path className="hue-potart-leaf" d="M168 150 C 140 146 120 124 122 96 C 150 100 170 122 168 150 Z" />
        <path className="hue-potart-leaf hue-potart-leaf--soft" d="M240 138 C 266 128 280 104 274 78 C 248 88 236 112 240 138 Z" />
        <path className="hue-potart-leaf" d="M202 120 C 186 98 188 70 204 52 C 220 72 218 100 202 120 Z" />
        <path className="hue-potart-leaf hue-potart-leaf--soft" d="M186 196 C 160 200 142 186 136 166 C 160 162 180 174 186 196 Z" />
        <path className="hue-potart-leaf" d="M214 188 C 238 196 258 186 266 166 C 242 158 222 168 214 188 Z" />
        </g>
      </g>

      {/* 陶器の鉢: 釉薬の面 → 光沢 → 口の土 → 輪郭（輪郭は線を描くように現れる） */}
      <path className="hue-potart-body" d="M122 252 C 102 300 112 360 154 386 Q 204 398 254 386 C 296 360 306 300 286 252 Z" fill="url(#hue-potart-glaze)" />
      <path className="hue-potart-sheen" d="M140 280 C 134 312 142 344 162 364 C 150 336 148 306 156 282 Z" />
      <ellipse className="hue-potart-soil" cx="204" cy="252" rx="80" ry="9" fill="url(#hue-potart-soil)" />
      <path
        className="hue-potart-outline"
        pathLength={1}
        d="M122 252 C 102 300 112 360 154 386 Q 204 398 254 386 C 296 360 306 300 286 252 C 270 244 138 244 122 252 Z"
      />
      <path className="hue-potart-outline hue-potart-outline--rim" pathLength={1} d="M122 252 C 138 261 270 261 286 252" />
    </svg>
  )
}
