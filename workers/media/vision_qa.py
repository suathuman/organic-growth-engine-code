#!/usr/bin/env python3
"""Mac-compatible product-fidelity and anatomy HEURISTICS (Directive 003 §5). Runs in daten/venvs/vision (OpenCV 5.1, MediaPipe
1.2.3 — Apache-2.0, CPU, no torch). Models: daten/models/mediapipe/* (sha256 pinned in scripts/native-licenses.py).
These are SCREENING signals, not verdicts: a pass never replaces independent review; a flag routes the asset to review.

fidelity <reference> <candidate>:
  - SIFT keypoints + Lowe ratio test + RANSAC homography → inlier count / ratio (does the candidate contain the reference's
    distinctive pattern/logo/print geometry?)
  - HSV histogram correlation on the matched region (colour drift)
anatomy <image>:
  - pose landmarker (up to 4 people): limb-length ratio plausibility (upper/lower arm, thigh/shin, left/right symmetry)
  - hand landmarker (up to 6 hands): hands not attributable to any detected wrist → "unattached hand"; > 2 hands per person
  - face detector: faces vs. pose count mismatch (duplicated/fused people)
Usage: vision_qa.py fidelity <ref> <cand> --models <dir> | vision_qa.py anatomy <img> --models <dir>
"""
import json, os, sys
import cv2
import numpy as np

def load(p, maxdim=1600):
    img = cv2.imread(p, cv2.IMREAD_COLOR)
    if img is None: raise ValueError(f'unreadable image: {os.path.basename(p)}')
    h, w = img.shape[:2]; s = min(1.0, maxdim / max(h, w))
    return cv2.resize(img, (int(w * s), int(h * s)), interpolation=cv2.INTER_AREA) if s < 1 else img

def fidelity(ref_p, cand_p):
    ref, cand = load(ref_p), load(cand_p)
    sift = cv2.SIFT_create(nfeatures=4000)
    k1, d1 = sift.detectAndCompute(cv2.cvtColor(ref, cv2.COLOR_BGR2GRAY), None)
    k2, d2 = sift.detectAndCompute(cv2.cvtColor(cand, cv2.COLOR_BGR2GRAY), None)
    out = {'check': 'product_fidelity', 'method': 'sift+ratio+ransac, hsv-hist', 'ref_keypoints': len(k1), 'cand_keypoints': len(k2)}
    if d1 is None or d2 is None or len(k1) < 20 or len(k2) < 20:
        out.update(verdict='insufficient_texture', inliers=0, inlier_ratio=0.0); return out
    good = [m for m, n in (p for p in cv2.BFMatcher(cv2.NORM_L2).knnMatch(d1, d2, k=2) if len(p) == 2) if m.distance < 0.75 * n.distance]
    inl, H = 0, None
    if len(good) >= 8:
        src = np.float32([k1[m.queryIdx].pt for m in good]).reshape(-1, 1, 2); dst = np.float32([k2[m.trainIdx].pt for m in good]).reshape(-1, 1, 2)
        H, mask = cv2.findHomography(src, dst, cv2.RANSAC, 5.0)
        inl = int(mask.sum()) if mask is not None else 0
    ratio = inl / max(1, min(len(k1), 1500))
    hist = None
    if H is not None:
        h, w = ref.shape[:2]; quad = cv2.perspectiveTransform(np.float32([[0, 0], [w, 0], [w, h], [0, h]]).reshape(-1, 1, 2), H)
        mask = np.zeros(cand.shape[:2], np.uint8); cv2.fillConvexPoly(mask, np.int32(quad), 255)
        if mask.sum() > 0:
            hr = cv2.calcHist([cv2.cvtColor(ref, cv2.COLOR_BGR2HSV)], [0, 1], None, [32, 32], [0, 180, 0, 256]); hc = cv2.calcHist([cv2.cvtColor(cand, cv2.COLOR_BGR2HSV)], [0, 1], mask, [32, 32], [0, 180, 0, 256])
            cv2.normalize(hr, hr); cv2.normalize(hc, hc); hist = float(cv2.compareHist(hr, hc, cv2.HISTCMP_CORREL))
    verdict = 'match' if inl >= 25 and ratio >= 0.02 and (hist is None or hist >= 0.5) else 'weak' if inl >= 10 else 'no_match'
    out.update(inliers=inl, inlier_ratio=round(ratio, 4), good_matches=len(good), hsv_hist_correl=None if hist is None else round(hist, 3), verdict=verdict)
    return out

def anatomy(img_p, models):
    import mediapipe as mp
    from mediapipe.tasks import python as mpt
    from mediapipe.tasks.python import vision as mpv
    img = load(img_p); rgb = cv2.cvtColor(img, cv2.COLOR_BGR2RGB); mimg = mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb)
    base = lambda f: mpt.BaseOptions(model_asset_path=os.path.join(models, f))
    pose = mpv.PoseLandmarker.create_from_options(mpv.PoseLandmarkerOptions(base_options=base('pose_landmarker_lite.task'), num_poses=4)).detect(mimg)
    hands = mpv.HandLandmarker.create_from_options(mpv.HandLandmarkerOptions(base_options=base('hand_landmarker.task'), num_hands=6)).detect(mimg)
    faces = mpv.FaceDetector.create_from_options(mpv.FaceDetectorOptions(base_options=base('blaze_face_short_range.tflite'))).detect(mimg)
    flags, people = [], []
    d = lambda a, b: float(np.hypot(a.x - b.x, a.y - b.y))
    wrists = []
    for i, lm in enumerate(pose.pose_landmarks):
        vis = lambda *ix: all((lm[j].visibility or 0) > 0.6 for j in ix)
        ratios = {}
        for side, (sh, el, wr, hp, kn, an) in {'left': (11, 13, 15, 23, 25, 27), 'right': (12, 14, 16, 24, 26, 28)}.items():
            if vis(sh, el, wr): ratios[f'{side}_forearm_upperarm'] = d(lm[el], lm[wr]) / max(1e-6, d(lm[sh], lm[el])); wrists.append((lm[wr].x, lm[wr].y, i))
            if vis(hp, kn, an): ratios[f'{side}_shin_thigh'] = d(lm[kn], lm[an]) / max(1e-6, d(lm[hp], lm[kn]))
        for k, v in ratios.items():
            if not (0.55 <= v <= 1.6): flags.append(f'person{i}:implausible_{k}:{v:.2f}')
        for a, b in (('left_forearm_upperarm', 'right_forearm_upperarm'), ('left_shin_thigh', 'right_shin_thigh')):
            if a in ratios and b in ratios and max(ratios[a], ratios[b]) / max(1e-6, min(ratios[a], ratios[b])) > 1.6: flags.append(f'person{i}:asymmetric_{a.split("_", 1)[1]}')
        people.append({k: round(v, 2) for k, v in ratios.items()})
    per_person = {}
    for h in hands.hand_landmarks:
        w = h[0]; near = [p for (x, y, p) in wrists if np.hypot(w.x - x, w.y - y) < 0.12]
        if wrists and not near: flags.append('unattached_hand')
        for p in near[:1]: per_person[p] = per_person.get(p, 0) + 1
    for p, n in per_person.items():
        if n > 2: flags.append(f'person{p}:more_than_two_hands:{n}')
    if len(faces.detections) > len(pose.pose_landmarks) + 1: flags.append(f'more_faces_than_bodies:{len(faces.detections)}>{len(pose.pose_landmarks)}')
    return {'check': 'anatomy', 'method': 'mediapipe pose/hand/face heuristics', 'people': len(pose.pose_landmarks), 'hands': len(hands.hand_landmarks), 'faces': len(faces.detections),
            'limb_ratios': people, 'flags': flags, 'verdict': 'flagged' if flags else ('no_person' if not pose.pose_landmarks else 'no_flags'),
            'note': 'screening heuristic: no_flags is NOT a pass — finger counts, fused garments and subtle errors need review'}

if __name__ == '__main__':
    a = sys.argv; models = a[a.index('--models') + 1] if '--models' in a else None
    try:
        r = fidelity(a[2], a[3]) if a[1] == 'fidelity' else anatomy(a[2], models) if a[1] == 'anatomy' else {'error': 'usage'}
    except Exception as e:
        r = {'error': str(e)[:300]}
    print(json.dumps(r))
