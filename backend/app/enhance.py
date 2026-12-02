"""CPU-only RGB enhancement; CLAHE changes LAB lightness, not RGB channels."""
from functools import lru_cache
from threading import local

import cv2
import numpy as np


@lru_cache(maxsize=128)
def gamma_lut(gamma):
    return np.rint(255*(np.arange(256)/255)**(1/gamma)).astype(np.uint8)


_thread = local()


def clahe_lightness(pixels, contrast, tiles=8):
    if min(pixels.shape[:2]) < 4 or contrast <= 0:
        return pixels
    key=(round(contrast,1), min(tiles,pixels.shape[0]), min(tiles,pixels.shape[1]))
    if getattr(_thread,'key',None)!=key:
        _thread.key=key
        _thread.clahe=cv2.createCLAHE(clipLimit=key[0],tileGridSize=key[1:])
    lab=cv2.cvtColor(pixels,cv2.COLOR_RGB2LAB)
    l,a,b=cv2.split(lab)
    return cv2.cvtColor(cv2.merge((_thread.clahe.apply(l),a,b)),cv2.COLOR_LAB2RGB)


def enhance(pixels,filters,previous=None):
    denoise=filters.get('denoise',.35)
    view=pixels
    if denoise>0 and previous is not None and previous.shape==pixels.shape:
        moving=cv2.compare(cv2.cvtColor(cv2.absdiff(pixels,previous),cv2.COLOR_RGB2GRAY),20,cv2.CMP_GT)
        view=cv2.addWeighted(pixels,1-.5*denoise,previous,.5*denoise,0)
        cv2.copyTo(pixels,moving,view)
    table=gamma_lut(round(filters.get('brightness',1.15),2))
    if denoise>.5:
        # A small edge-preserving residual, upsampled without replacing fine edges.
        small=cv2.resize(view,None,fx=.25,fy=.25,interpolation=cv2.INTER_AREA) if min(view.shape[:2])>=16 else view
        smooth=cv2.bilateralFilter(small,5,35,35)
        delta=cv2.addWeighted(smooth,1,small,-1,128)
        delta=cv2.resize(delta,(view.shape[1],view.shape[0]),interpolation=cv2.INTER_LINEAR)
        weight=2*(denoise-.5)
        view=cv2.addWeighted(view,1,delta,weight,-128*weight)
    view=cv2.LUT(view,table)
    if filters.get('autoWB',False):
        channels=np.array(cv2.mean(view)[:3])
        gain=np.clip(channels.mean()/np.maximum(1,channels),.65,1.6)
        table=np.rint(np.clip(np.arange(256)[:,None]*gain,0,255)).astype(np.uint8).reshape(1,256,3)
        view=cv2.LUT(view,table)
    view=clahe_lightness(view,filters.get('contrast',2.))
    amount=.6*filters.get('sharpen',.25)
    if amount>0:
        view=cv2.addWeighted(view,1+amount,cv2.GaussianBlur(view,(0,0),1.2),-amount,0)
    return view