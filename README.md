# Boston Sky Planner

보스턴·케임브리지 실제 3D 도시 위에서 **해·달·별이 언제 어디에 뜨는지** 보고, 사진 찍을 자리를 계획하는 웹앱입니다.

**사이트:** https://mingyupark01.github.io/boston-sky-planner/

## 기능
- **1인칭 360° 뷰:** 위치와 발밑 위 높이를 정하면 그 자리에서 본 하늘과 도시를 보여줘요. 드래그로 둘러보고, 휠이나 핀치로 화각을 바꿔요(35mm 환산 초점거리 표시).
- **해·달·별:** 시각에 맞춰 해와 달(위상, 밝은 쪽 방향 포함)의 위치를 대기 굴절까지 반영해 그려요. 밤에는 별과 은하수 배경이 나와요.
- **별·행성·별자리:** 밝은 별 3,200개, 행성 5개, 별자리 88개의 선과 한국어 이름을 보여줘요. 건물 뒤에 있는 별은 숨기고, 별이나 행성을 클릭하면 이름·등급·방위·고도가 나와요.
- **바라볼 곳 지정:** 지도에서 건물을 클릭하면 그쪽으로 카메라를 돌려요. 지도에는 1인칭 시야가 흰 부채꼴로 표시돼요.
- **해·달 궤적 오버레이:** 오늘 해와 달이 지나갈 길을 시간 눈금과 함께 화면 위에 표시해요.
- **건물에 가려지는지:** 보스턴 시와 케임브리지 시의 공식 3D 건물 모델로 시야선을 계산해요.
- **하늘 차트:** 그 자리의 스카이라인과 오늘의 해·달 경로를 한 장에 보여주고, "실제로 보이는 시간"도 알려줘요.
- **타임랩스:** 1분/초, 10분/초, 1시간/초로 시간을 흘려 보거나 거꾸로 돌릴 수 있어요.
- **이벤트로 바로 이동:** 일출·일몰·골든아워·블루아워·월출·월몰.
- **링크 공유:** 위치·방향·화각·시각이 URL에 담겨요.

## 처음 쓰는 법
1. 사이트를 열면 Cesium ion 토큰을 물어봐요. 토큰은 브라우저(localStorage)에만 저장돼요.
2. ion.cesium.com의 Asset Depot에서 **Google Photorealistic 3D Tiles**를 My Assets에 추가해 두세요.
3. 토큰이 없어도 "토큰 없이 둘러보기"를 누르면 시 3D 건물 모델만으로 쓸 수 있어요.

## 데이터
| 데이터 | 출처 |
|---|---|
| 보스턴 건물 (2026-06 판) | Boston Planning Department — 3D Smart Model |
| 케임브리지 건물 (2023) | City of Cambridge GIS — 3D Building Models |
| 실사 3D (화면 표시 전용) | Google Photorealistic 3D Tiles (Cesium ion 경유) |
| 지형 | Cesium World Terrain |
| 천체 계산 | [astronomy-engine](https://github.com/cosinekitty/astronomy) |
| 별 목록·별자리 | [d3-celestial](https://github.com/ofrohn/d3-celestial) (BSD-3, HYG/Hipparcos) |
| 바닥 지도 | OpenStreetMap |

- 좌표 변환: MA State Plane(ftUS, NAD83) → WGS84. 높이는 NAVD88에 GEOID18을 더해 타원체고로 바꿔요(보스턴 N ≈ −27.8 m).
- 구글 타일은 정책상 화면 표시에만 쓰고, 높이 측정이나 가림 계산에는 쓰지 않아요. 가림 계산은 모두 시 공개 3D 모델(`data/*.occ.gz`)로 해요.
- 나무, 간판, 크레인, 최근 신축 건물은 빠져 있을 수 있어요.

## 구조
```
index.html, css/, js/
  js/app.js    Cesium 화면, UI, 카메라
  js/astro.js  해·달 위치, 위상, 일출·일몰 등 이벤트
  js/occ.js    시 3D 모델 기반 레이캐스트(가림 판정, 스카이라인)
data/
  *.glb        화면용 건물 메시 (meshopt 압축, 중심점 기준 ENU 좌표)
  *.occ.gz     가림 계산용 메시
  tiles.json   타일 목록과 기준점
tools/convert.py   OBJ 원본을 위 형식으로 바꾸는 스크립트
tools/build_stars.py  data/sky.json(별·별자리)을 만드는 스크립트
```

## 데이터 다시 만들기
```bash
# 1) 원본 OBJ 받기 (타일 예: BOS_G_4, Camb3D_G-4)
#    https://maps.bostonplans.org/3d/Bos3d_BldgModels_20260624_OBJ/BOS_G_4_BldgModels_OBJ.zip
#    https://cambmagisdata.blob.core.windows.net/camb3d/Camb3D_G-4_2023_Bulding_Models_OBJ.zip
#    raw/obj/G_4/ 와 raw/camb/G-4/ 에 압축 풀기
# 2) 변환
pip install pyproj numpy pygltflib tifffile imagecodecs
SKY_RAW=raw GEOID_TIF=us_noaa_g2018u0.tif python3 tools/convert.py data_raw
# 3) glb 압축
npx @gltf-transform/cli optimize data_raw/X.glb data/X.glb --compress meshopt --texture-compress false --simplify false
```
