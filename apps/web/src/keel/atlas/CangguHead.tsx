import { useId } from "react";
import type { HeadGeometry } from "./serpent";

export interface CangguHeadProps {
  head: HeadGeometry;
  hasCurrent: boolean;
}

/**
 * 「苍骨」dragon skull for the Dragon Atlas view.
 * Derived from canggu.svg with baked jaw transforms, shortened snout, sharpened brow ridge,
 * occipital ring removed, varied canine dentition, unified --color-bone* CSS tokens,
 * instance-scoped useId() defs, and .detail-micro progressive detail groups.
 *
 * Neck pivot in local coordinates is (375, 495); snout tip is near (975, 485).
 */
const PIVOT_X = 375;
const PIVOT_Y = 495;
const LOCAL_SCALE = 0.275;

const LINE = "var(--color-bone-line)";
const DEEP = "var(--color-bone-deep)";
const BONE = "var(--color-bone)";
const SHADE = "var(--color-bone-shade)";

const SKULL_CLIP = "M346 497 C348 469 356 439 377 411 C396 384 421 371 454 369 C473 338 502 313 538 312 L565 318 C590 326 608 346 622 368 C630 384 644 394 663 399 C698 408 729 417 764 410 C794 405 823 393 850 397 C878 401 908 404 934 417 C958 430 972 454 975 479 C979 498 971 510 957 519 C934 533 910 537 886 543 C867 549 845 551 822 550 C793 551 766 559 741 561 C707 565 672 561 640 560 C613 561 588 573 558 576 C524 580 501 565 484 548 C465 529 450 527 434 539 C417 550 397 547 386 533 C372 519 353 515 346 497 Z";
const JAW_CLIP = "M443 548 C464 549 479 562 501 572 C527 583 557 590 590 597 C655 611 723 610 784 600 C844 592 905 570 959 549 C954 562 938 573 918 581 C879 599 837 613 792 623 C727 637 660 645 594 634 C544 627 510 613 479 595 C456 583 441 566 443 548 Z";

const HORN_RIDGES_THICK = "M526 355 Q538 352 544 341 M519 341 Q531 338 537 327 M510 329 Q523 325 530 313 M502 317 Q514 313 520 301 M493 305 Q504 301 509 289 M484 293 Q495 290 498 279";
const HORN_RIDGES_THIN = "M474 283 Q484 279 486 269 M459 270 Q469 267 471 258 M446 258 Q455 255 456 246 M431 241 Q439 239 439 231 M417 226 Q425 224 425 216 M402 208 Q409 206 408 198 M391 188 Q397 187 396 180 M379 168 Q385 166 383 160 M368 147 Q375 145 372 139 M361 123 Q367 121 363 117 M404 369 Q413 365 416 355 M384 357 Q393 353 396 343 M365 345 Q374 339 377 329 M345 329 Q353 324 355 315 M327 314 Q335 309 337 300 M308 296 Q315 291 316 282 M288 271 Q295 267 294 259 M271 245 Q278 242 277 235";
const JAW_MICRO = "M536 609 q6 4 4 9 m1 -4 l7 2 M555 611 q6 4 4 9 m1 -4 l7 2 M574 612 q6 4 4 9 m1 -4 l7 2 M593 614 q6 4 4 9 m1 -4 l7 2 M612 615 q6 4 4 9 m1 -4 l7 2 M631 616 q6 4 4 9 m1 -4 l6 2 M648 617 q5 4 3 9 m1 -4 l5 2 M663 618 q5 4 3 9 m1 -4 l5 2 M677 619 q5 4 3 9 m1 -4 l5 2 M692 619 q5 4 3 9 m1 -4 l5 2 M707 619 q5 4 3 9 m1 -4 l5 2 M722 618 q5 4 3 9 m1 -4 l5 2 M737 617 q5 4 3 9 m1 -4 l5 2 M752 616 q5 4 3 9 m1 -4 l5 2 M766 615 q5 4 3 9 m1 -4 l5 2 M781 614 q5 4 3 9 m1 -4 l5 2 M796 612 q5 4 3 9 m1 -4 l5 2 M811 610 q5 4 3 9 m1 -4 l5 2 M826 608 q5 4 3 9 m1 -4 l5 2 M840 606 q5 4 3 9 m1 -4 l5 2 M855 604 q5 4 3 9 m1 -4 l5 2";
const ENGRAVE_SUTURES = "M581 347 C590 362 596 377 598 386 M608 377 C610 389 616 398 623 404 M664 405 C672 414 675 426 676 438 L683 444 L680 452 L687 460 L690 478 M692 416 C699 425 704 434 706 446 M721 427 C729 438 733 447 734 458 M768 413 C773 421 777 434 777 446 L783 453 L780 463 M826 407 C828 416 830 427 832 434 M857 407 C862 420 865 433 866 446 M925 426 C925 435 927 443 933 452 M466 391 L458 407 L466 418 L459 427 M420 410 L430 417 L428 428 M547 490 L549 502 L561 507 L564 518 M586 498 C590 509 598 516 609 519 M359 458 C365 462 370 464 378 466 M798 432 l5 6 l-2 8 l7 5 l-2 6 M702 486 l2 8 l7 2 l3 8 M913 436 l-2 8 l5 5 M847 498 l6 -3 l4 3 M605 530 l6 5 l8 -1";
const ENGRAVE_SCALES = "M691 462 q7 3 12 0 m-9 5 q6 3 13 -1 M704 467 q7 3 12 0 m-9 5 q6 3 13 -1 M717 471 q7 3 12 0 m-9 5 q6 3 13 -1 M730 472 q7 3 12 0 m-9 5 q6 3 13 -1 M744 471 q7 3 12 0 m-9 5 q6 3 13 -1 M757 468 q7 3 12 0 m-9 5 q6 3 13 -1 M770 463 q7 3 12 0 m-9 5 q6 3 13 -1 M784 458 q7 3 12 0 m-9 5 q6 3 13 -1 M797 454 q7 3 12 0 m-9 5 q6 3 13 -1 M810 452 q7 3 12 0 m-9 5 q6 3 13 -1 M823 453 q7 3 12 0 m-9 5 q6 3 13 -1 M837 456 q7 3 12 0 m-9 5 q6 3 13 -1 M850 460 q7 3 12 0 m-9 5 q6 3 13 -1 M393 422 q-5 10 -3 18 M402 418 q-5 10 -3 18 M411 415 q-5 10 -3 18 M420 414 q-5 10 -3 18 M429 412 q-5 10 -3 18 M438 412 q-5 10 -3 18 M447 412 q-5 10 -3 18 M456 414 q-5 10 -3 18 M465 415 q-5 10 -3 18 M474 418 q-5 10 -3 18 M483 422 q-5 10 -3 18 M492 426 q-5 10 -3 18 M501 431 q-5 10 -3 18 M489 368 q2 8 8 13 M499 362 q2 8 8 13 M509 358 q2 8 8 13 M519 356 q2 8 8 13 M529 355 q2 8 8 13 M539 356 q2 8 8 13 M549 358 q2 8 8 13 M559 362 q2 8 8 13 M569 368 q2 8 8 13";
const MICRO_HIGHLIGHTS = "M670 408 C699 421 726 425 750 422 M788 416 C808 409 829 406 847 408 M890 416 C911 422 929 432 941 447 M928 457 Q939 471 940 484 M713 489 C723 501 734 507 747 510 M411 490 Q433 494 452 506 M529 535 C554 554 579 563 604 565 M565 608 Q592 615 617 617";
const UPPER_TEETH = "M624 556 C619 573 621 594 630 608 C635 589 643 573 645 557Z M666 559 C665 566 668 573 674 578 C675 570 679 565 681 558Z M704 559 C701 569 706 581 713 587 C715 574 720 567 723 559Z M748 559 C746 566 750 574 756 579 C758 571 762 565 764 558Z M787 553 C784 564 788 577 796 584 C798 572 804 562 807 550Z M839 542 C834 566 838 594 851 616 C856 593 870 568 872 537 C861 538 850 540 839 542Z M894 531 C893 541 898 550 905 555 C908 545 912 538 914 527Z M925 520 C926 528 931 536 937 540 C939 531 943 525 945 516Z";
const UPPER_TEETH_HI = "M630 560 Q628 579 630 597 M710 562 L713 579 M793 556 L796 575 M848 545 Q844 574 851 601 M901 533 L904 547";
const LOWER_TEETH = "M736 602 C740 593 743 589 748 586 C747 594 751 598 753 600Z M778 595 C781 584 786 578 792 574 C789 585 793 590 795 592Z M815 586 C819 571 825 562 834 556 C829 572 834 579 836 582Z M875 572 C880 563 885 558 891 555 C887 564 890 568 891 569Z";
const PORES = "M670.0 528a4 3 0 1 0 8.0 0a4 3 0 1 0 -8.0 0 M702.0 531a4 3 0 1 0 8.0 0a4 3 0 1 0 -8.0 0 M734.0 532a4 3 0 1 0 8.0 0a4 3 0 1 0 -8.0 0 M769.0 524a3 3 0 1 0 6.0 0a3 3 0 1 0 -6.0 0 M802.0 520a3 2 0 1 0 6.0 0a3 2 0 1 0 -6.0 0 M836.0 518a4 3 0 1 0 8.0 0a4 3 0 1 0 -8.0 0 M859.0 513a3 2 0 1 0 6.0 0a3 2 0 1 0 -6.0 0 M939.0 498a3 2 0 1 0 6.0 0a3 2 0 1 0 -6.0 0";

export function CangguHead({ head, hasCurrent }: CangguHeadProps) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const id = (name: string) => `${uid}-${name}`;
  const scale = Math.round(head.scale * LOCAL_SCALE * 1000) / 1000;

  return (
    <g
      transform={`translate(${head.x} ${head.y}) rotate(${head.angle}) scale(${scale}) translate(-${PIVOT_X} -${PIVOT_Y})`}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <defs>
        <linearGradient id={id("ivory")} x1="520" y1="315" x2="640" y2="610" gradientUnits="userSpaceOnUse">
          <stop stopColor="#ffffff" />
          <stop offset="0.34" stopColor={BONE} />
          <stop offset="0.68" stopColor={SHADE} />
          <stop offset="1" stopColor={DEEP} />
        </linearGradient>
        <linearGradient id={id("bone")} x1="0.12" y1="0" x2="0.86" y2="1">
          <stop stopColor="#ffffff" />
          <stop offset="0.35" stopColor={BONE} />
          <stop offset="0.72" stopColor={SHADE} />
          <stop offset="1" stopColor={DEEP} />
        </linearGradient>
        <linearGradient id={id("horn")} x1="280" y1="120" x2="544" y2="377" gradientUnits="userSpaceOnUse">
          <stop stopColor={DEEP} />
          <stop offset="0.34" stopColor={SHADE} />
          <stop offset="0.6" stopColor={BONE} />
          <stop offset="1" stopColor={DEEP} />
        </linearGradient>
        <linearGradient id={id("far")} x1="0.1" y1="0" x2="0.85" y2="1">
          <stop stopColor={BONE} />
          <stop offset="0.48" stopColor={SHADE} />
          <stop offset="1" stopColor={DEEP} />
        </linearGradient>
        <radialGradient id={id("cavity")} cx="0.6" cy="0.58" r="0.82">
          <stop stopColor="#1d1c1a" />
          <stop offset="0.52" stopColor={LINE} />
          <stop offset="0.85" stopColor={DEEP} />
          <stop offset="1" stopColor={SHADE} />
        </radialGradient>
        <radialGradient id={id("glint")}>
          <stop stopColor="#ffffff" />
          <stop offset="0.28" stopColor="var(--color-intent)" />
          <stop offset="0.72" stopColor="var(--color-intent)" stopOpacity="0.45" />
          <stop offset="1" stopColor="var(--color-intent)" stopOpacity="0" />
        </radialGradient>
        <clipPath id={id("skull-clip")}>
          <path d={SKULL_CLIP} />
        </clipPath>
        <clipPath id={id("jaw-clip")}>
          <path d={JAW_CLIP} />
        </clipPath>
      </defs>

      {/* Horns */}
      <g>
        <path d={"M443 407 C407 384 377 365 349 341 C286 323 246 297 210 253 C181 218 164 173 143 133 C177 164 203 203 243 243 C269 268 291 287 319 300 C292 267 271 233 256 190 C236 139 235 94 250 63 C246 95 249 130 267 170 C287 219 320 264 361 300 C364 303 367 306 370 309 C380 286 392 267 410 255 C393 281 385 304 385 329 C415 349 442 357 463 380 Z"} fill={`url(#${id("far")})`} stroke={LINE} strokeWidth="1.4" />
        <path d={"M250 63 C239 114 252 172 274 218 C294 261 319 296 349 323 C384 355 415 376 447 393 C408 381 378 359 344 330 C307 298 280 263 260 218 C241 172 232 111 250 63 Z M143 133 C170 185 192 229 225 263 C261 300 302 325 349 341 C294 329 252 303 215 262 C183 224 163 177 143 133 Z"} fill={LINE} opacity="0.22" />
        <path d={"M250 73 C244 140 272 214 308 260 C343 310 405 354 451 389 M152 145 C186 185 208 233 242 263 C269 288 296 306 325 319"} fill="none" stroke="#ffffff" strokeWidth="1.8" opacity="0.72" />
        <path d={"M577 366 C564 334 550 314 533 296 C561 286 585 266 602 242 C624 244 643 238 656 225 C642 232 622 229 607 224 C628 190 640 157 635 125 C626 164 611 193 592 216 C568 240 541 253 505 263 C488 250 472 236 458 222 C472 200 480 183 480 174 C497 162 510 144 514 128 C501 146 490 153 479 158 C480 134 472 109 457 90 C463 124 463 148 455 172 C451 187 446 199 439 210 C398 166 365 110 354 55 C349 90 354 127 371 163 C390 208 423 247 461 279 C500 311 516 346 525 389 Z"} fill={`url(#${id("horn")})`} stroke={LINE} strokeWidth="1.5" />
        <path d={"M354 55 C349 90 354 127 371 163 C390 208 423 247 461 279 C500 311 516 346 525 389 L537 381 C527 342 510 306 473 274 C431 238 401 202 382 163 C364 127 357 92 354 55 Z M533 296 C561 286 585 266 602 242 C624 244 643 238 656 225 C638 236 620 236 603 234 C582 258 560 278 525 285 Z"} fill={LINE} opacity="0.24" />
        <path d={"M439 210 C449 194 456 178 459 162 C465 135 463 111 457 90 C472 128 474 158 461 188 C456 202 449 215 444 220 Z"} fill="#ffffff" opacity="0.42" />
        <path d={"M354 66 C364 137 404 195 450 237 C498 277 536 313 549 369 M460 102 C472 148 457 193 441 220 M503 276 C561 273 608 229 630 151"} fill="none" stroke="#ffffff" strokeWidth="2.4" opacity="0.78" />
        <path className="detail-micro" d={HORN_RIDGES_THICK + " " + HORN_RIDGES_THIN} fill="none" stroke={LINE} strokeWidth="1" opacity="0.5" />
      </g>

      {/* Occipital spines (pipe ring removed for clean neck transition) */}
      <g>
        <path d={"M402 439 C361 417 338 406 309 382 C294 368 281 348 270 328 C276 366 286 397 309 420 C331 444 354 458 378 470 Z M385 460 C339 454 309 453 278 434 C301 465 337 480 371 486 Z M369 483 C331 487 313 500 281 490 C306 511 335 515 366 509 Z"} fill={`url(#${id("far")})`} stroke={LINE} strokeWidth="1.2" />
        <path d={"M313 539 C330 539 349 529 366 522 C373 531 380 538 391 542 C372 555 351 570 335 595 C330 560 322 556 303 558 Z"} fill={`url(#${id("bone")})`} stroke={LINE} strokeWidth="1.2" />
        <path d={"M341 538 Q358 530 376 533"} fill="none" stroke="#ffffff" strokeWidth="2" opacity="0.75" />
      </g>

      {/* Oral cavity (baked jaw coordinates, no non-uniform scale) */}
      <g>
        <path d={"M451 536 C527 535 577 552 646 549 C718 543 770 552 831 544 C879 537 933 535 964 530 C957 551 931 563 901 572 C847 590 786 606 723 612 C649 616 562 604 500 582 C475 572 457 554 451 536 Z"} fill={`url(#${id("cavity")})`} stroke={LINE} strokeWidth="1.4" />
        <path d={"M569 571 C660 595 729 591 795 579 C846 569 892 554 942 543 C904 562 861 577 811 589 C738 606 660 609 586 588 Z"} fill="#1d1c1a" opacity="0.62" />
      </g>

      {/* Lower jaw (baked coordinates) */}
      <g>
        <path d={"M443 548 C464 549 479 562 501 572 C527 583 557 590 590 597 C655 611 723 610 784 600 C844 592 905 570 959 549 C954 562 938 573 918 581 C879 599 837 613 792 623 C727 637 660 645 594 634 C544 627 510 613 479 595 C456 583 441 566 443 548 Z"} fill={`url(#${id("bone")})`} stroke={LINE} strokeWidth="1.8" />
        <path d={"M458 558 C483 583 531 610 591 621 C670 638 751 628 813 613 C872 598 922 577 948 560 C919 575 863 591 813 602 C748 616 677 626 611 615 C548 606 497 585 475 562 Z"} fill={DEEP} opacity="0.48" />
        <path d={"M476 572 C523 599 566 615 627 621 C687 629 755 619 813 606 C867 594 919 573 951 556"} fill="none" stroke="#ffffff" strokeWidth="2.6" opacity="0.85" />
        <path d={"M574 603 C596 604 608 609 614 616 C600 619 582 617 572 611 Z"} fill={BONE} opacity="0.78" />
        <path d={"M449 548 C437 555 440 570 454 576 C468 583 487 578 492 568 C495 559 482 549 467 546 Z M468 573 C463 597 444 615 421 629 C405 638 390 645 374 655 C408 649 431 642 449 629 C472 613 482 597 482 580 Z M476 589 C488 609 494 625 487 645 C483 662 471 678 457 692 C481 679 497 665 503 648 C509 629 502 611 492 597 Z M516 611 C515 626 526 638 542 649 C532 635 533 625 537 618 Z M548 623 C553 639 573 649 594 654 C578 645 570 636 570 629 Z"} fill={`url(#${id("bone")})`} stroke={LINE} strokeWidth="1.15" />
        <path d={"M454 556 C448 561 451 567 459 570 C468 572 477 569 479 565 C480 560 472 555 464 554 Z"} fill={`url(#${id("cavity")})`} stroke={SHADE} strokeWidth="1.1" />
        <path d={"M474 596 Q484 619 480 636"} fill="none" stroke="#ffffff" strokeWidth="1.8" opacity="0.75" />
        <path
          className="detail-micro"
          clipPath={`url(#${id("jaw-clip")})`}
          d={JAW_MICRO}
          fill="none"
          stroke={DEEP}
          strokeWidth="0.9"
          opacity="0.58"
        />
      </g>

      {/* Cranium, brow ridge, eye, zygomatic arch, nostril & dentition */}
      <g>
        <path d={SKULL_CLIP} fill={`url(#${id("ivory")})`} stroke={LINE} strokeWidth="2" />
        <g clipPath={`url(#${id("skull-clip")})`}>
          <path d={"M347 491 C363 438 414 390 453 391 C480 347 537 330 576 352 C613 372 621 406 653 418 C705 441 754 440 797 422 C848 398 919 415 964 447 C946 417 919 399 875 390 L476 284 L327 361 Z"} fill="#ffffff" opacity="0.72" />
          <path d={"M380 487 C422 452 457 443 475 448 C510 467 536 493 566 503 C609 518 645 513 664 492 C692 470 716 471 741 480 C786 498 837 483 876 469 C913 456 945 453 979 469 L987 546 L522 607 L354 542 Z"} fill={DEEP} opacity="0.42" />
          <path d={"M630 391 C660 409 698 427 739 428 C773 429 798 418 828 419 C819 429 798 445 770 449 C730 456 693 449 665 433 Z"} fill="#ffffff" opacity="0.7" />
          <path d={"M647 439 C671 440 690 452 704 470 C721 491 735 509 759 512 C785 517 816 504 840 505 C821 523 791 535 761 535 C727 534 699 516 681 493 C669 479 658 458 647 439 Z"} fill={DEEP} opacity="0.36" />
          <path d={"M360 474 C376 467 390 471 399 488 C411 511 420 522 438 528 C423 544 402 545 387 531 C372 517 352 509 350 494 Z"} fill={LINE} opacity="0.32" />
        </g>

        {/* Angular dragon brow crest */}
        <path d={"M451 372 C474 330 518 311 552 323 L576 346 C585 362 584 381 570 393 C546 378 525 375 502 385 C480 393 461 389 451 372Z"} fill={`url(#${id("bone")})`} stroke={LINE} strokeWidth="1.2" />
        <path d={"M466 367 C489 334 522 325 548 334 L568 354 C573 363 571 371 568 378 C539 363 505 365 483 378"} fill="none" stroke="#ffffff" strokeWidth="2.2" opacity="0.82" />
        <path d={"M460 374 C478 384 495 382 513 378 C536 373 555 378 569 389"} fill="none" stroke={DEEP} strokeWidth="1.2" />
        <path d={"M358 441 C349 416 336 395 318 378 C342 383 366 399 381 418 C392 407 402 399 416 393 C402 376 389 363 370 351 C403 353 434 367 452 386 C473 372 497 368 517 375 C479 383 445 403 427 428 C401 434 379 442 358 441 Z"} fill={`url(#${id("bone")})`} stroke={LINE} strokeWidth="1.3" />
        <path d={"M330 385 C350 395 367 410 378 425 M388 359 C410 369 430 384 440 394"} fill="none" stroke="#ffffff" strokeWidth="1.7" opacity="0.75" />

        {/* Eye socket & active intent glint */}
        <g>
          <path d={"M480 422 C487 395 514 379 547 378 C577 379 603 394 626 410 C642 423 649 433 650 444 C637 459 611 472 580 473 C549 474 519 461 495 445 C486 437 481 429 480 422 Z"} fill={`url(#${id("far")})`} stroke={LINE} strokeWidth="1.4" />
          <path d={"M494 421 C510 404 532 396 554 399 C584 404 604 420 635 440 C614 454 596 462 575 461 C546 458 522 447 504 433 C498 429 495 425 494 421 Z"} fill={`url(#${id("cavity")})`} stroke={LINE} strokeWidth="1.2" />
          <path d={"M494 421 C509 405 533 398 554 400 C581 404 607 421 635 440 C607 429 579 415 554 413 C531 409 513 414 494 421 Z"} fill="#1d1c1a" opacity="0.82" />
          <path d={"M514 440 C533 454 554 465 579 464 C601 463 620 453 635 443 C613 451 598 456 579 455 C554 456 533 447 514 440 Z"} fill={SHADE} opacity="0.6" />
          <path d={"M486 419 C501 394 528 385 550 388 C575 392 595 405 614 419"} fill="none" stroke="#ffffff" strokeWidth="3.2" opacity="0.82" />
          <path d={"M499 443 C521 461 551 472 581 469 C607 466 629 456 643 446"} fill="none" stroke={BONE} strokeWidth="2.2" opacity="0.85" />
          <path d={"M503 427 C521 417 541 414 560 418 C583 423 605 433 623 441 C598 436 578 432 560 433 C540 433 525 438 515 441 Z"} fill="#1d1c1a" opacity="0.72" />
          {hasCurrent && (
            <g>
              <ellipse cx="591" cy="439" rx="18" ry="11" fill={`url(#${id("glint")})`} opacity="0.85" />
              <ellipse cx="592" cy="438" rx="4.2" ry="5.5" fill="var(--color-intent)" />
              <circle cx="593.5" cy="436" r="1.8" fill="#ffffff" opacity="0.95" />
            </g>
          )}
          <path d={"M478 412 C490 380 518 358 552 361 L584 374 C605 389 623 410 644 426 C659 437 666 444 672 448 C656 451 640 448 626 442 C598 432 579 414 554 408 C528 401 503 403 478 412Z"} fill={`url(#${id("bone")})`} stroke={LINE} strokeWidth="1.2" />
          <path d={"M490 398 C511 379 536 377 556 382 C582 389 603 411 623 426"} fill="none" stroke="#ffffff" strokeWidth="2.2" opacity="0.8" />
          <path d={"M517 398 C541 390 559 399 577 408 C596 418 610 429 631 437"} fill="none" stroke={DEEP} strokeWidth="1.1" />
        </g>

        {/* Zygomatic fenestra & cheek arch */}
        <path d={"M379 477 C401 451 434 445 457 456 C481 465 496 489 490 512 C474 533 453 539 428 532 C403 524 383 504 379 477 Z"} fill={`url(#${id("cavity")})`} stroke={DEEP} strokeWidth="1.2" />
        <path d={"M390 477 C406 458 429 454 447 462 C468 471 482 488 483 505 C465 492 453 477 435 475 C419 473 404 478 393 490 Z"} fill="#1d1c1a" opacity="0.6" />
        <path d={"M386 481 C399 507 427 526 449 527 C465 524 480 516 486 507"} fill="none" stroke={BONE} strokeWidth="2.4" opacity="0.85" />
        <path d={"M380 450 C412 435 447 438 473 452 C502 468 514 491 538 511 C566 535 600 544 642 541 C660 541 668 548 679 555 C658 571 632 578 598 571 C565 565 540 547 514 531 C493 519 467 503 443 493 C417 482 393 480 372 484 C370 472 372 461 380 450 Z"} fill={`url(#${id("bone")})`} stroke={LINE} strokeWidth="1.4" />
        <path d={"M382 460 C413 448 442 453 464 466 C490 481 510 503 538 523 C575 551 612 558 655 551"} fill="none" stroke="#ffffff" strokeWidth="3" opacity="0.82" />
        <path d={"M390 478 C419 477 449 491 476 505 C503 518 520 535 542 547 C575 567 611 575 641 566"} fill="none" stroke={DEEP} strokeWidth="1.2" />
        <path d={"M363 484 C369 505 380 520 394 533 C407 548 417 564 424 586 C433 574 435 560 432 547 C427 520 409 499 394 482 Z"} fill={`url(#${id("bone")})`} stroke={LINE} strokeWidth="1.3" />
        <path d={"M370 489 C376 513 396 530 407 548"} fill="none" stroke="#ffffff" strokeWidth="1.9" opacity="0.78" />

        {/* Nostril */}
        <path d={"M870 472 C886 452 903 446 918 453 C932 459 936 471 930 485 C922 501 905 511 888 510 C877 508 869 496 870 482 Z"} fill={`url(#${id("far")})`} stroke={LINE} strokeWidth="1.2" />
        <path d={"M879 479 C887 464 900 457 911 461 C922 465 926 473 919 484 C911 495 901 500 890 499 C883 496 877 490 879 479 Z"} fill={`url(#${id("cavity")})`} />
        <path d={"M879 477 C889 459 908 453 918 465"} fill="none" stroke="#ffffff" strokeWidth="2.2" opacity="0.82" />
        <path d={"M882 492 C891 507 910 498 920 485"} fill="none" stroke={SHADE} strokeWidth="1.5" />
        <path d={"M894 480 C901 473 908 470 915 474 C908 486 901 491 893 489 Z"} fill="#1d1c1a" opacity="0.65" />

        {/* Upper lip ridge & bone pores */}
        <path d={"M638 543 C673 534 702 545 730 544 C765 546 798 532 830 533 C862 534 890 525 917 519 C933 517 948 515 964 507 C953 524 937 533 919 538 C886 547 862 554 829 553 C799 553 766 567 735 565 C698 564 673 553 640 561 Z"} fill={`url(#${id("bone")})`} stroke={DEEP} strokeWidth="1" />
        <path d={"M651 547 C682 542 704 554 733 553 C766 554 802 539 831 541 C875 541 916 528 954 518"} fill="none" stroke="#ffffff" strokeWidth="2.4" opacity="0.82" />
        <path className="detail-micro" d={PORES} fill={DEEP} opacity="0.6" />

        {/* Varied dentition with prominent canines */}
        <g>
          <path d={UPPER_TEETH} fill={`url(#${id("bone")})`} stroke={LINE} strokeWidth="1.1" />
          <path d={UPPER_TEETH_HI} fill="none" stroke="#ffffff" strokeWidth="1.5" opacity="0.85" />
          <path d={LOWER_TEETH} fill={`url(#${id("bone")})`} stroke={LINE} strokeWidth="1.05" />
        </g>
      </g>

      {/* Progressive micro-engraving (hidden when atlas scales down) */}
      <g className="detail-micro" clipPath={`url(#${id("skull-clip")})`} fill="none">
        <path d={ENGRAVE_SUTURES} stroke={LINE} strokeWidth="0.95" opacity="0.58" />
        <path d={ENGRAVE_SCALES} stroke={DEEP} strokeWidth="0.7" opacity="0.55" />
      </g>

      {/* Whiskers */}
      <g>
        <path d={"M943 476 C967 445 973 405 983 365 C993 323 1011 294 1035 292 C1053 290 1065 304 1063 325 C1060 307 1049 297 1036 298 C1014 303 999 332 988 368 C977 410 968 448 945 480 Z M928 541 C964 565 983 590 1005 633 C1028 680 1031 717 1011 744 C995 765 965 771 942 753 C964 765 990 760 1007 740 C1026 716 1025 682 1001 636 C981 598 961 568 926 546 Z"} fill={`url(#${id("far")})`} stroke={LINE} strokeWidth="0.6" />
        <path d={"M948 504 C991 483 1008 456 1021 421 C1028 401 1031 378 1029 361 C1035 383 1034 405 1027 425 C1015 465 993 493 950 508 Z M884 573 C910 602 921 627 919 654 C918 686 904 711 882 723 C904 712 919 691 922 663 C925 633 914 603 887 571 Z M565 631 C563 673 543 714 511 742 C487 764 460 774 439 774 C463 778 490 770 516 750 C551 724 571 683 571 635 Z"} fill={`url(#${id("far")})`} opacity="0.8" />
        <path d={"M926 539 C932 534 936 536 938 542 C938 550 932 552 928 547 Z M937 475 C940 469 946 468 949 473 C950 480 943 484 940 481 Z"} fill={`url(#${id("bone")})`} stroke={LINE} strokeWidth="0.9" />
      </g>

      {/* Micro rim highlights */}
      <path className="detail-micro" d={MICRO_HIGHLIGHTS} fill="none" stroke="#ffffff" strokeWidth="1.2" opacity="0.72" />
    </g>
  );
}
