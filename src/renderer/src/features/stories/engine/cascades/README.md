# Face cascades

OpenCV-format LBP cascades read by `../face-cascade.ts` (Stitch's own evaluator, no OpenCV at run time). They find
faces in story stills so speech bubbles stay off them (`../bubble-map.ts`). Both are bundled unmodified.

| File | Finds | Source | Licence |
| --- | --- | --- | --- |
| `lbpcascade_animeface.xml` | drawn faces (anime, manga, comic) | <https://github.com/nagadomi/lbpcascade_animeface> | MIT — © 2011 nagadomi (the notice is in the file's header) |
| `lbpcascade_frontalface.xml` | photographed faces, frontal | OpenCV, `data/lbpcascades/lbpcascade_frontalface.xml` (<https://github.com/opencv/opencv>) | OpenCV's licence (Apache 2.0; releases before 4.5: 3-clause BSD) |

To add another cascade: it must be `featureType` LBP with stump weak classifiers (`opencv_traincascade -featureType LBP`),
then list it in `index.ts` with the number of agreeing windows that separates its faces from look-alikes on real stills.
